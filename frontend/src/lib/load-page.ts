const KEY = 'promitto:reloaded-for-page';

/** A page's code could not be fetched, even after a reload. */
export class PageLoadError extends Error {
  constructor(cause: unknown) {
    super("A page's code could not be loaded", { cause });
    this.name = 'PageLoadError';
  }
}

/**
 * Load the code of a page that is split off from the main bundle.
 *
 * After a deploy the server no longer has the files an open tab was built with,
 * so the fetch fails. A reload picks up the new build and lands on the same
 * page; the draft is already saved. Only one reload is tried until a load works
 * again, so a file that is really missing can't cause a loop.
 */
export async function loadPage<T>(
  load: () => Promise<T>,
  reload: () => void = () => window.location.reload(),
): Promise<T> {
  try {
    const page = await load();
    forget();
    return page;
  } catch (err) {
    // Offline, a reload can't bring the file either.
    if (!navigator.onLine || !rememberReload()) throw new PageLoadError(err);
    console.warn('Could not load this page, reloading for the current version', err);
    reload();
    // Keeps the spinner up until the reload happens.
    return new Promise<never>(() => {});
  }
}

/** False if a reload was tried already, or can't be remembered. */
function rememberReload(): boolean {
  try {
    if (sessionStorage.getItem(KEY)) return false;
    sessionStorage.setItem(KEY, '1');
    return true;
  } catch {
    return false;
  }
}

function forget(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nothing was remembered */
  }
}
