/**
 * Lets the phone's Back button close the dialog on top instead of leaving the
 * page under it, along with what was typed.
 *
 * While a dialog is open there is one extra step in the history, with the same
 * address. Back takes that step, and the dialog is asked to close. If it stays
 * open (still working, or the user wants to go on editing) the step is put back.
 */
type Dialog = { close: () => void };

const open: Dialog[] = [];
// The extra step is there, as far as this page knows.
let stepped = false;
// The next popstate is our own history.back().
let ours = false;

const onTop = () => (window.history.state as { dialog?: true } | null)?.dialog === true;

function step(): void {
  // Same state, so the router sees the same page before and after.
  window.history.pushState({ ...(window.history.state as object | null), dialog: true }, '');
  stepped = true;
}

function onPopState(): void {
  if (ours) {
    ours = false;
    // One opened in the meantime.
    if (open.length > 0) step();
    return;
  }
  const top = open.at(-1);
  if (!stepped || !top) return;
  stepped = false;
  top.close();
  // Once React has taken it away, or not.
  setTimeout(() => {
    if (open.length > 0 && !stepped) step();
  }, 0);
}

/** Returns what to call when the dialog is gone. */
export function closeOnBack(close: () => void): () => void {
  const dialog: Dialog = { close };
  if (open.length === 0 && !stepped) {
    window.addEventListener('popstate', onPopState);
    if (!ours) step();
  }
  open.push(dialog);
  return () => {
    open.splice(open.indexOf(dialog), 1);
    // Later, because one dialog often follows another.
    setTimeout(() => {
      if (open.length > 0 || !stepped) return;
      stepped = false;
      // Not if the page has moved on: that would take the user back again.
      if (!onTop()) return;
      ours = true;
      window.history.back();
    }, 0);
  };
}
