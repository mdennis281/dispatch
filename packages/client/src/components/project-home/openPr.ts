import { useChats } from "../../stores/chats.js";
import { openChat } from "../../stores/navigation.js";

/** To the chat that made it, which is where its review and checks are; else to GitHub. */
export function openPr({ chatId, url }: { chatId?: string; url: string }): void {
  if (chatId && useChats.getState().byId[chatId]) openChat(chatId);
  else window.open(url, "_blank", "noopener,noreferrer");
}
