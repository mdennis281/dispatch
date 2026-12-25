import { useState } from "react";
import { MessageSquare } from "lucide-react";
import { Button } from "../ui/Button.js";
import { Chip } from "../ui/Chip.js";
import { useChats } from "../../stores/chats.js";
import { selectChat } from "../../stores/navigation.js";
import { useOverlay, useView } from "../../stores/view.js";
import { ensureChatLoaded } from "../../lib/actions.js";

/**
 * The chat a resource belongs to, as a button that navigates there — or a plain
 * "unattributed" marker.
 *
 * That marker is the whole reason the registry exists. A worktree with no owner
 * used to be indistinguishable from one whose owner the app simply hadn't
 * worked out yet; now it is a visible, fixable state.
 */
export function ChatChip({ chatId }: { chatId?: string }) {
  const chat = useChats((s) => (chatId ? s.byId[chatId] : undefined));
  const close = useOverlay("workspace").close;
  if (!chatId) return <Chip tone="warn">unattributed</Chip>;
  if (!chat) return <UnlistedChat chatId={chatId} />;
  return (
    <Button
      variant="subtle"
      size="sm"
      className="max-w-[18rem] gap-1 px-1.5 text-xs"
      onClick={() => {
        selectChat(chatId);
        close();
      }}
      title={`Go to “${chat.title}”`}
    >
      <MessageSquare size={11} className="shrink-0" />
      <span className="truncate">{chat.title}</span>
    </Button>
  );
}

/**
 * A chat the store does not hold. That says nothing about whether it exists:
 * the load cap leaves out every chat past its project's newest 200, and this
 * used to read "chat gone" for all of them: 2,934 rows on a real install, not
 * one of which had lost its chat. So it offers to open the chat, and only the
 * server's own "no such chat" may call it gone.
 */
function UnlistedChat({ chatId }: { chatId: string }) {
  const [state, setState] = useState<"unknown" | "looking" | "failed" | "gone">("unknown");
  if (state === "gone") return <Chip tone="neutral">chat gone</Chip>;

  const open = async () => {
    setState("looking");
    try {
      if (!(await ensureChatLoaded(chatId))) return setState("gone");
    } catch {
      return setState("failed");
    }
    // Closed while the chat was on its way: do not pull the reader out of
    // whatever they went on to.
    if (useView.getState().overlay !== "workspace") return;
    selectChat(chatId);
    useView.getState().closeOverlay();
  };

  return (
    <Button
      variant="subtle"
      size="sm"
      className="gap-1 px-1.5 text-xs"
      disabled={state === "looking"}
      onClick={() => void open()}
      title="This chat is not in the loaded list. Click to look it up and open it."
    >
      <MessageSquare size={11} className="shrink-0" />
      {state === "failed" ? "Couldn’t open chat, try again" : "Open chat"}
    </Button>
  );
}
