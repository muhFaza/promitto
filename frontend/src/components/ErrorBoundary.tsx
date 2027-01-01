import { Component, type ReactNode } from 'react';
import { PageLoadError } from '../lib/load-page';
import { Button } from './ui/Button';

type Props = {
  children: ReactNode;
  /** A new value clears the error, so moving to another page works again. */
  resetKey?: string;
};

/**
 * Shows a message where a page threw, instead of React removing everything.
 * React itself still prints the error to the console.
 */
export class ErrorBoundary extends Component<Props, { error: unknown; failed: boolean }> {
  state = { error: null as unknown, failed: false };

  static getDerivedStateFromError(error: unknown) {
    return { error, failed: true };
  }

  componentDidUpdate(prev: Props) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null, failed: false });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const notLoaded = this.state.error instanceof PageLoadError;
    return (
      <main className="mx-auto max-w-2xl px-4 pb-16 pt-10 sm:px-6" role="alert">
        <h1 className="font-display text-3xl italic leading-tight text-ink">
          {notLoaded ? "This page didn't load" : 'Something went wrong here'}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-ink-soft">
          {notLoaded
            ? 'Check your connection and try again.'
            : 'This does not stop your scheduled messages.'}{' '}
          If you were writing a message, it is saved on this device.
        </p>
        <div className="mt-5 flex flex-wrap items-center gap-4">
          <Button onClick={() => window.location.reload()}>Try again</Button>
          {/* A full load on purpose: whatever broke may still be in memory. */}
          <a
            href="/app"
            className="inline-flex min-h-[44px] items-center text-sm font-medium text-ink underline underline-offset-4"
          >
            Go to New message
          </a>
        </div>
      </main>
    );
  }
}
