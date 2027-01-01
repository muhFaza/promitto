import QRCode from 'qrcode';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../api/client';
import { CodeToType, NumberForm } from '../components/LinkWithCode';
import { WaStatusDot } from '../components/WaStatusIndicator';
import { Button } from '../components/ui/Button';
import { ConfirmModal } from '../components/ui/ConfirmModal';
import { ListError } from '../components/ui/ListParts';
import { Spinner } from '../components/ui/Spinner';
import { errorText } from '../lib/error-text';
import { isPhone, spacedPhone } from '../lib/link-code';
import { guessE164 } from '../lib/phone';
import { describeWaError } from '../lib/wa-words';
import { useWaStore } from '../stores/wa';

type View =
  /** Nothing linked: choose how, and start. */
  | 'start'
  /** Waiting for WhatsApp to give a code. */
  | 'asking'
  | 'code'
  | 'qr'
  | 'connecting'
  /** Linked, but not connected right now. */
  | 'stored'
  | 'connected';

const TITLES: Record<View, [title: string, sub: string]> = {
  start: ['Not linked', 'Link your WhatsApp first. Then Promitto can send your messages.'],
  asking: ['Getting a code', 'This takes a few seconds.'],
  code: ['Waiting for your phone', 'After the code, it connects by itself.'],
  qr: ['Scan the code', 'After that, it connects by itself.'],
  connecting: ['Connecting', 'This can take a moment.'],
  stored: ['Not connected', 'Your number is still linked. No messages are sent until it is connected.'],
  connected: ['Connected', 'Promitto can send your messages.'],
};

const TEXT_BUTTON =
  'inline-flex min-h-[44px] items-center text-sm font-medium text-ink underline underline-offset-4';

/** Seconds until `until`, counting down. 0 when there is nothing to count. */
function useSecondsLeft(until: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === undefined) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [until]);
  return until === undefined ? 0 : Math.max(0, Math.ceil((until - now) / 1_000));
}

export function WhatsApp() {
  const known = useWaStore((s) => s.known);
  const status = useWaStore((s) => s.status);
  const jid = useWaStore((s) => s.jid);
  const lastError = useWaStore((s) => s.lastError);
  const latestQr = useWaStore((s) => s.latestQr);
  const linkCode = useWaStore((s) => s.linkCode);
  const streamStale = useWaStore((s) => s.streamStale);
  const { connect, linkWithCode, disconnect, logout, fetchStatus } = useWaStore.getState();

  const [onPhone] = useState(isPhone);
  // A QR code can't be scanned from the phone it is on, so there the code comes first.
  const [method, setMethod] = useState<'code' | 'qr'>(onPhone ? 'code' : 'qr');
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState<'code' | 'connect' | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The server refused because it has a link we didn't know of.
  const [refused, setRefused] = useState(false);
  // A code was on screen. If it goes without a link, say so.
  const [hadCode, setHadCode] = useState(false);
  const [confirming, setConfirming] = useState<'disconnect' | 'logout' | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Counts what the user started, so the answer to something they have since
  // cancelled is ignored.
  const action = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const secondsLeft = useSecondsLeft(linkCode?.until);

  const view: View =
    status === 'connected'
      ? 'connected'
      : status === 'qr_pending' && linkCode && secondsLeft > 0
        ? 'code'
        : busy === 'code'
          ? 'asking'
          : status === 'connecting' || busy === 'connect'
            ? 'connecting'
            : status === 'qr_pending' && method === 'qr'
              ? 'qr'
              : jid || refused
                ? 'stored'
                : 'start';

  // The header holds the event stream, but only asks for the status once. Coming
  // here after it gave up would show an old status on the page that is for fixing it.
  function load() {
    setLoadError(null);
    fetchStatus().catch((err: unknown) => setLoadError(errorText(err)));
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, []);

  // Also after a reload in the middle of it: the number is still the one to ask for.
  useEffect(() => {
    if (!linkCode) return;
    setPhone(spacedPhone(linkCode.phone));
    setHadCode(true);
    setError(null);
  }, [linkCode]);

  // Newer than whatever we were told last.
  useEffect(() => {
    if (lastError) setError(null);
  }, [lastError]);

  useEffect(() => {
    if (view !== 'connected') return;
    setHadCode(false);
    setRefused(false);
    setError(null);
  }, [view]);

  // The button that was pressed goes away with its view. Keyboard and screen reader
  // go on from the top of the next one instead of the top of the page.
  const lastView = useRef(view);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    if (document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true });
  }, [view]);

  async function run(what: 'code' | 'connect', request: () => Promise<void>) {
    const mine = ++action.current;
    setBusy(what);
    setError(null);
    try {
      await request();
    } catch (err) {
      if (mine !== action.current) return;
      setError(errorText(err));
      if (err instanceof ApiError && err.code === 'wa_already_linked') {
        setRefused(true);
        void fetchStatus().catch(() => {});
      }
    } finally {
      if (mine === action.current) setBusy(null);
    }
  }

  const getCode = () => {
    setMethod('code');
    void run('code', () => linkWithCode(guessE164(phone) ?? phone));
  };
  const showQr = () => {
    setMethod('qr');
    setHadCode(false);
    void run('connect', connect);
  };
  const reconnect = () => void run('connect', connect);

  async function cancel() {
    action.current += 1;
    setBusy(null);
    setError(null);
    setHadCode(false);
    setMethod(onPhone ? 'code' : 'qr');
    try {
      await disconnect();
    } catch (err) {
      setError(errorText(err));
    }
  }

  if (!known) {
    return (
      <Page>
        {loadError ? (
          <ListError
            title="Couldn't load your WhatsApp status"
            message={loadError}
            busy={false}
            onRetry={load}
          />
        ) : (
          <div role="status" className="mt-10 flex items-center gap-2 text-sm text-ink-soft">
            <Spinner /> Loading…
          </div>
        )}
      </Page>
    );
  }

  const [title, sub] = TITLES[view];
  const loggedOut = view === 'start' && status === 'logged_out';
  const last = lastError ? describeWaError(lastError, status) : null;
  // What went wrong, most recent first. The server's own words are about the last
  // connection, so they only fit while there is none.
  const problem =
    error ??
    (view === 'start' || view === 'stored'
      ? (last?.text ?? (hadCode && view === 'start' ? 'That code no longer works.' : null))
      : null);

  return (
    <Page>
      <section className="mt-6 border-y border-rule py-6 sm:mt-8 sm:py-8">
        <div className="flex items-start gap-4">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-rule bg-paper-raised">
            <WaStatusDot status={view === 'start' ? 'disconnected' : status} size="md" />
          </span>
          <div role="status" className="min-w-0">
            <p className="font-display text-2xl italic leading-tight text-ink">
              {loggedOut ? 'Not linked any more' : title}
            </p>
            <p className="mt-1 text-sm text-ink-soft">
              {view === 'connecting' && hadCode ? 'Your phone confirmed it. Nearly there.' : sub}
            </p>
          </div>
        </div>

        {streamStale && (
          <p className="mt-5 border-l-2 border-amber-soft bg-amber-soft-bg px-4 py-3 text-[13px] text-ink">
            The connection to Promitto stopped. What you see here may be old. It tries again by
            itself.
          </p>
        )}

        {/* With a code on screen it belongs to the buttons below that. */}
        {problem && view !== 'code' && <Problem>{problem}</Problem>}
        {last?.technical && view !== 'connected' && (
          <details className="mt-3 text-[13px] text-ink-soft">
            <summary className="inline-flex min-h-[44px] cursor-pointer items-center underline underline-offset-4">
              Technical details
            </summary>
            <p className="break-words font-mono text-[12px]">{last.technical}</p>
          </details>
        )}

        <div className="mt-6">
          {view === 'start' && (
            <>
              <h2 ref={headingRef} tabIndex={-1} className="mb-3 text-base font-medium outline-none">
                {method === 'code' ? 'Link with a code' : 'Link with a QR code'}
              </h2>
              {method === 'code' ? (
                <NumberForm
                  phone={phone}
                  onChange={setPhone}
                  onSubmit={getCode}
                  submitLabel={hadCode ? 'Get a new code' : 'Get a code'}
                />
              ) : (
                <>
                  <p className="mb-4 text-sm text-ink-soft">
                    You scan it with WhatsApp on your phone.
                  </p>
                  <Button onClick={showQr}>Show QR code</Button>
                </>
              )}
              <div className="mt-4">
                {method === 'code' ? (
                  <button type="button" className={TEXT_BUTTON} onClick={showQr}>
                    {onPhone ? 'WhatsApp is on another phone: show a QR code' : 'Use a QR code instead'}
                  </button>
                ) : (
                  <button type="button" className={TEXT_BUTTON} onClick={() => setMethod('code')}>
                    Can't scan? Link with a code instead
                  </button>
                )}
              </div>
            </>
          )}

          {(view === 'asking' || view === 'connecting') && (
            <div className="flex flex-wrap items-center gap-4">
              <Spinner size={20} />
              <Button
                variant="secondary"
                // A number that is already linked would stop sending.
                onClick={() => (jid ? setConfirming('disconnect') : void cancel())}
              >
                Cancel
              </Button>
            </div>
          )}

          {view === 'code' && linkCode && (
            <>
              <CodeToType
                key={linkCode.code}
                code={linkCode.code}
                phone={linkCode.phone}
                secondsLeft={secondsLeft}
                headingRef={headingRef}
              />
              {problem && <Problem>{problem}</Problem>}
              <div className="mt-6 flex flex-wrap gap-2">
                {/* aria-disabled rather than disabled, which would drop keyboard focus. */}
                <Button
                  variant="secondary"
                  aria-disabled={busy === 'code'}
                  onClick={busy === 'code' ? undefined : getCode}
                >
                  {busy === 'code' ? 'Getting a new code…' : 'Get a new code'}
                </Button>
                <Button variant="secondary" onClick={() => void cancel()}>
                  Cancel
                </Button>
              </div>
              <div className="mt-2">
                <button type="button" className={TEXT_BUTTON} onClick={showQr}>
                  Use a QR code instead
                </button>
              </div>
            </>
          )}

          {view === 'qr' && (
            <>
              <h2 ref={headingRef} tabIndex={-1} className="text-base font-medium outline-none">
                Scan this with WhatsApp
              </h2>
              <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-ink-soft marker:text-ink-muted">
                <li>
                  Open WhatsApp on the phone you want to link. On Android tap the three dots at the
                  top right, on iPhone tap You (or Settings).
                </li>
                <li>Tap Linked devices, then Link a device.</li>
                <li>Point the camera at this code.</li>
              </ol>
              <div className="mt-5 inline-block border border-rule bg-paper-raised p-4">
                {latestQr ? (
                  <QrCanvas text={latestQr} />
                ) : (
                  <div className="flex h-[256px] w-[256px] items-center justify-center text-ink-muted">
                    <Spinner size={24} />
                  </div>
                )}
              </div>
              <div className="mt-5">
                <Button variant="secondary" onClick={() => void cancel()}>
                  Cancel
                </Button>
              </div>
              <div className="mt-2">
                <button type="button" className={TEXT_BUTTON} onClick={() => setMethod('code')}>
                  Can't scan? Link with a code instead
                </button>
              </div>
            </>
          )}

          {(view === 'connected' || view === 'stored') && (
            <>
              {jid && (
                <div className="mb-5">
                  <h2 ref={headingRef} tabIndex={-1} className="eyebrow outline-none">
                    Linked number
                  </h2>
                  <p className="mt-1 break-all font-mono text-xl text-ink">{spacedPhone(jid)}</p>
                  <p className="mt-2 text-sm text-ink-soft">
                    Your messages are sent from this number. If it is the wrong one, log out of
                    WhatsApp here. Then link the right one.
                  </p>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                {view === 'stored' ? (
                  <Button onClick={reconnect}>Connect</Button>
                ) : (
                  <Button variant="secondary" onClick={() => setConfirming('disconnect')}>
                    Disconnect
                  </Button>
                )}
                <Button variant="danger" onClick={() => setConfirming('logout')}>
                  Log out of WhatsApp
                </Button>
              </div>
            </>
          )}
        </div>
      </section>

      {confirming === 'disconnect' && (
        <ConfirmModal
          title="Disconnect WhatsApp?"
          confirmLabel="Disconnect"
          onConfirm={async () => {
            action.current += 1;
            setBusy(null);
            await disconnect();
          }}
          onClose={() => setConfirming(null)}
          fallbackFocus={headingRef}
        >
          <p>
            Your number stays linked. But no messages are sent until you connect again. A message
            that is more than 6 hours late is not sent.
          </p>
        </ConfirmModal>
      )}
      {confirming === 'logout' && (
        <ConfirmModal
          title="Log out of WhatsApp?"
          confirmLabel="Log out of WhatsApp"
          onConfirm={async () => {
            await logout();
            setRefused(false);
            setError(null);
          }}
          onClose={() => setConfirming(null)}
          fallbackFocus={headingRef}
        >
          <p>
            This unlinks {jid ? spacedPhone(jid) : 'your number'} from Promitto. No messages are sent
            until you link a number again. A message that is more than 6 hours late is not sent.
          </p>
        </ConfirmModal>
      )}
    </Page>
  );
}

function Page({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-4 pb-24 pt-6 sm:px-6 sm:pt-10">
      <h1 className="font-display text-4xl italic leading-none text-ink">WhatsApp</h1>
      <p className="mt-3 text-sm text-ink-soft">
        Promitto sends your messages from your own WhatsApp number.
      </p>
      {children}
    </main>
  );
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p
      role="alert"
      className="mt-5 break-words border-l-2 border-accent-warm bg-accent-warm-soft px-4 py-3 text-sm text-ink"
    >
      {children}
    </p>
  );
}

function QrCanvas({ text }: { text: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    void QRCode.toCanvas(ref.current, text, {
      errorCorrectionLevel: 'L',
      margin: 1,
      width: 256,
      color: { dark: '#1A1A1A', light: '#FBF8F1' },
    }).catch(() => {});
  }, [text]);
  return <canvas ref={ref} role="img" aria-label="QR code to link WhatsApp" />;
}
