/** Messages queued to wake a chat at a set time, by chat. Server truth, always the full list. */
import { create } from "zustand";
import type { ChatWake } from "@dispatch/shared";
import { api } from "../lib/api.js";

interface WakesState {
  byChat: Record<string, ChatWake[]>;
  set: (chatId: string, wakes: ChatWake[]) => void;
}

export const useWakes = create<WakesState>((set) => ({
  byChat: {},
  set: (chatId, wakes) =>
    set((s) => {
      const byChat = { ...s.byChat };
      if (wakes.length) byChat[chatId] = wakes;
      else delete byChat[chatId];
      return { byChat };
    }),
}));

/** Read one chat's. Best-effort: a failed read keeps the last answer. */
export async function loadWakes(chatId: string): Promise<void> {
  try {
    useWakes.getState().set(chatId, await api.chats.wakes(chatId));
  } catch {
    /* keep whatever we last knew */
  }
}
