import { useEffect, useState } from 'react';
import { ApiError } from '../api/client';
import * as schedulerApi from '../api/scheduler';
import { missingFromRepeat, type Repeat } from '../lib/recurrence';

export type CronPreview = {
  runs: number[];
  /** Why the server rejected the expression. */
  invalid: string | null;
  /** False until there is an answer for exactly this expression. */
  checked: boolean;
};

// More than is shown, so a short gap further along still gets noticed.
const COUNT = 20;

/** Ask the server when `cron` runs. Null means there is nothing to ask yet. */
export function useCronPreview(cron: string | null, timezone: string): CronPreview {
  const key = cron ? `${timezone} ${cron}` : null;
  const [answer, setAnswer] = useState<{
    key: string;
    runs: number[];
    invalid: string | null;
  } | null>(null);

  useEffect(() => {
    if (!cron || !key) return;
    let stale = false;
    const t = setTimeout(() => {
      schedulerApi
        .preview(cron, timezone, COUNT)
        .then((r) => {
          if (!stale) setAnswer({ key, runs: r.runs, invalid: null });
        })
        .catch((err: unknown) => {
          if (stale) return;
          // Anything but a 400 says nothing about the expression. Let it
          // through: saving checks it again.
          const rejected = err instanceof ApiError && err.status === 400;
          setAnswer({ key, runs: [], invalid: rejected ? err.message : null });
        });
    }, 250);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [cron, timezone, key]);

  // An answer about the previous expression is no answer.
  const current = answer && answer.key === key ? answer : null;
  return {
    runs: current?.runs ?? [],
    invalid: current?.invalid ?? null,
    checked: current !== null,
  };
}

/** Why this repeat can't be saved yet, or null. */
export function repeatProblem(repeat: Repeat, preview: CronPreview): string | null {
  const missing = missingFromRepeat(repeat);
  if (missing) return missing;
  // The plain controls can only build valid cron, so they never wait.
  if (repeat.kind !== 'advanced') return null;
  if (!preview.checked) return 'wait a moment while the repeat is checked';
  return preview.invalid ? 'fix the repeat' : null;
}
