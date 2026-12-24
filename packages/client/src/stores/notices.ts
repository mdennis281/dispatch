import { create } from "zustand";
import { splitRequestId } from "../lib/apiError.js";

/**
 * Transient toast surface for `notice` / `error` WS events (rollback confirms,
 * interrupts, "no checkpoint", action failures). These used to be dropped on the
 * floor; the reducer now pushes them here and `<Toasts/>` renders a small,
 * auto-dismissing stack at the app corner. Purely ephemeral — never persisted.
 */
export type NoticeLevel = "info" | "warn" | "error";

export interface Toast {
  id: string;
  level: NoticeLevel;
  text: string;
  /** Optional secondary line (e.g. an error detail). */
  detail?: string;
  chatId?: string;
  /** The failed request behind it, when there was one. `push` takes it off the end of the words. */
  requestId?: string;
  createdAt: number;
}

/** How long a toast lingers before auto-dismiss (errors linger longer). */
const TTL: Record<NoticeLevel, number> = {
  info: 4_000,
  warn: 6_000,
  error: 9_000,
};
/** With a request id on it: long enough to read what broke and then reach for the id. */
const TRACEABLE_TTL = 20_000;
/** Cap the visible stack so a flurry of events can't tower off-screen. */
const MAX = 4;

interface NoticesStore {
  toasts: Toast[];
  push: (t: Omit<Toast, "id" | "createdAt" | "requestId"> & { id?: string }) => void;
  dismiss: (id: string) => void;
  clear: () => void;
}

let seq = 0;

export const useNotices = create<NoticesStore>((set) => ({
  toasts: [],
  push: (t) => {
    const id = t.id ?? `toast-${Date.now()}-${seq++}`;
    const text = splitRequestId(t.text);
    const detail = splitRequestId(t.detail);
    const toast: Toast = {
      id,
      level: t.level,
      text: text.text,
      detail: detail.text,
      chatId: t.chatId,
      requestId: detail.requestId ?? text.requestId,
      createdAt: Date.now(),
    };
    set((s) => ({ toasts: [...s.toasts, toast].slice(-MAX) }));
    window.setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) }));
    }, toast.requestId ? TRACEABLE_TTL : TTL[toast.level]);
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  clear: () => set({ toasts: [] }),
}));
