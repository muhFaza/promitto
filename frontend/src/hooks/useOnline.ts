import { useEffect, useState, useSyncExternalStore } from 'react';

function subscribe(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

/**
 * What the phone says about its own connection. False is reliable; true only
 * means there is some network, not that Promitto can be reached.
 */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine);
}

/** True once the phone has been offline for a few seconds without a break. */
export function useOfflineForAWhile(ms = 3_000): boolean {
  const online = useOnline();
  const [since, setSince] = useState(false);
  useEffect(() => {
    if (online) return;
    const t = setTimeout(() => setSince(true), ms);
    return () => {
      clearTimeout(t);
      setSince(false);
    };
  }, [online, ms]);
  return since;
}
