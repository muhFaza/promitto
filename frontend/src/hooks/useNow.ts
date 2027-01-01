import { useSyncExternalStore } from 'react';
import { clock } from '../lib/clock';

/** Current epoch ms. One clock for the whole app, so everything on screen agrees. */
export function useNow(): number {
  return useSyncExternalStore(clock.subscribe, clock.read);
}
