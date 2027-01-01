import { create } from 'zustand';

export type ToastLevel = 'info' | 'success' | 'error';

/** A button in the toast. Resolve to close the toast, reject to leave it open. */
export type ToastAction = { label: string; run: () => Promise<void> };

export type Toast = {
  id: string;
  message: string;
  level: ToastLevel;
  action?: ToastAction;
  /** The message an action in it is for. */
  about?: string;
  /** Where focus goes when the toast leaves while it has it. */
  returnFocus?: () => HTMLElement | null;
};

type UiState = {
  toasts: Toast[];
  pushToast: (t: Omit<Toast, 'id'>) => void;
  removeToast: (id: string) => void;
  /** That message has changed since, so there is nothing left to take back. */
  dropActionsFor: (messageId: string) => void;
};

/** ToastContainer takes each one away again after a while. */
export const useUiStore = create<UiState>()((set) => ({
  toasts: [],
  pushToast: (t) => {
    const id = Math.random().toString(36).slice(2, 10);
    set((s) => ({ toasts: [...s.toasts, { id, ...t }] }));
  },
  removeToast: (id) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
  dropActionsFor: (messageId) =>
    set((s) =>
      s.toasts.some((x) => x.about === messageId)
        ? { toasts: s.toasts.filter((x) => x.about !== messageId) }
        : s,
    ),
}));
