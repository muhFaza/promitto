// Shared by the compose and edit forms, whose fields hold more than one control
// and so can't sit inside <Field>'s single <label>.
export const LABEL = 'mb-1.5 block text-[13px] font-medium text-ink-soft';

export const TEXTAREA =
  'block w-full rounded-sm border border-rule-field bg-paper-raised px-3 py-2.5 text-base text-ink placeholder:text-ink-muted transition-colors focus:border-ink focus:outline-none disabled:bg-paper-deep disabled:text-ink-muted sm:text-sm';

const CHIP =
  'inline-flex min-h-[44px] items-center justify-center rounded-sm border text-[13px] transition-colors disabled:cursor-not-allowed';

export function chip(pressed: boolean): string {
  return pressed
    ? `${CHIP} border-ink bg-ink font-medium text-paper-raised`
    : `${CHIP} border-rule-field bg-paper-raised text-ink-soft hover:border-ink hover:text-ink`;
}

export const MAX_TEXT = 4000;
