import type { WaStatus } from '../api/wa';
import { cn } from '../lib/cn';
import { shortStatus } from '../lib/wa-words';

type Tone = 'live' | 'pending' | 'idle' | 'danger';

const TONES: Record<WaStatus, Tone> = {
  connected: 'live',
  connecting: 'pending',
  qr_pending: 'pending',
  disconnected: 'idle',
  logged_out: 'idle',
  failed: 'danger',
};

const DOT: Record<Tone, string> = {
  live: 'bg-accent',
  pending: 'bg-amber-soft',
  idle: 'bg-ink-muted',
  danger: 'bg-accent-warm',
};

const TEXT: Record<Tone, string> = {
  live: 'text-accent',
  pending: 'text-amber-soft',
  idle: 'text-ink-muted',
  danger: 'text-accent-warm',
};

type DotProps = { status: WaStatus; size?: 'sm' | 'md' };

export function WaStatusDot({ status, size = 'sm' }: DotProps) {
  const tone = TONES[status];
  const dim = size === 'md' ? 'h-2.5 w-2.5' : 'h-2 w-2';
  const pulse = tone === 'pending' || tone === 'live';
  return (
    <span className={cn('relative inline-flex', dim)} aria-hidden>
      {pulse && (
        <span
          className={cn(
            'absolute inline-flex h-full w-full animate-ping rounded-full opacity-50',
            DOT[tone],
          )}
        />
      )}
      <span className={cn('relative inline-flex rounded-full', dim, DOT[tone])} />
    </span>
  );
}

type LabelProps = { status: WaStatus; linked: boolean; className?: string };

export function WaStatusLabel({ status, linked, className }: LabelProps) {
  return (
    <span
      className={cn(
        'text-[13px] font-medium',
        TEXT[TONES[status]],
        className,
      )}
    >
      {shortStatus(status, linked)}
    </span>
  );
}
