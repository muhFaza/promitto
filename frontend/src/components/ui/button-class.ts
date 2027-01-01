import { cn } from '../../lib/cn';

export type Variant = 'primary' | 'secondary' | 'danger' | 'ghost';

const VARIANTS: Record<Variant, string> = {
  primary:
    'bg-ink text-paper-raised hover:bg-ink-soft disabled:bg-ink-muted disabled:hover:bg-ink-muted',
  secondary:
    'bg-paper-raised text-ink border border-rule hover:border-ink hover:bg-paper disabled:text-ink-muted disabled:border-rule',
  danger:
    'bg-accent-warm text-paper-raised hover:brightness-95 disabled:bg-accent-warm-soft disabled:text-ink-muted',
  ghost: 'bg-transparent text-ink-soft hover:bg-paper-deep',
};

/** For a link that should look like a button. */
export function buttonClass(variant: Variant, className?: string): string {
  return cn(
    'inline-flex min-h-[44px] items-center justify-center rounded-sm px-4 py-2 text-sm font-medium tracking-tight transition-colors duration-150 disabled:cursor-not-allowed',
    VARIANTS[variant],
    className,
  );
}
