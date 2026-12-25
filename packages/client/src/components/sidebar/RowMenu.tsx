import { Trash2, Pencil, Menu, RefreshCw, Activity, Skull, Copy } from "lucide-react";
import type { Chat } from "@dispatch/shared";
import { Popover, MenuItem } from "../ui/Popover.js";
import { IconButton } from "../ui/IconButton.js";
import { openOverlay } from "../../stores/view.js";
import { actions } from "../../lib/actions.js";
import { cn } from "../../lib/cn.js";
import type { useCopyId } from "../../lib/useCopyId.js";
import { PauseChatMenuItem } from "../chat/PauseChatMenuItem.js";
import type { ChatRename } from "../chat/useChatRename.js";
import { ReadOnlyDisabled } from "../ui/ReadOnly.js";
import type { BranchProcesses } from "./useBranchProcesses.js";
import type { RowTrayState } from "./useRowTray.js";

/** A chat row's options menu, and the tray button that opens it. */
export function RowMenu({
  chat,
  tray: { setTrayHeld },
  rename,
  copyId,
  processes: { processCount, killing, killTip, onKillProcesses },
  setConfirmDelete,
}: {
  chat: Chat;
  tray: RowTrayState;
  rename: ChatRename;
  copyId: ReturnType<typeof useCopyId>;
  processes: BranchProcesses;
  setConfirmDelete: (open: boolean) => void;
}) {
  return (
    <Popover
      side="right"
      align="end"
      className="min-w-[232px] p-1"
      trigger={({ open, toggle }) => (
        <IconButton size="sm" tip="Chat options" active={open} onClick={toggle}>
          <Menu />
        </IconButton>
      )}
    >
      {(_close, closeAfter) => {
        const choose = (run: () => void) => {
          // Some choices (notably Rename) unmount this rail. Defer
          // them through Popover's shared close lifecycle so the full
          // retract finishes before the action can remove its trigger.
          closeAfter(() => {
            setTrayHeld(false);
            run();
          });
        };

        return (
          <div className="flex flex-col">
            {/* Same split as the transcript header's menu: a viewer
                keeps the reads, the writes are disabled. */}
            <ReadOnlyDisabled>
            <MenuItem icon={<Pencil />} onClick={() => choose(rename.start)}>
              Rename
            </MenuItem>
            <MenuItem
              icon={<RefreshCw />}
              onClick={() => choose(() => actions.regenerateTitle(chat.id))}
            >
              Regenerate title
            </MenuItem>
            </ReadOnlyDisabled>
            {/* The CHAT id — what `chat_read`/`chat_find` and every chat
                route are keyed by. Same item, same wording and same
                toast as the transcript header's menu: the sidebar is
                where you are when you want to hand another agent the id
                of a chat you are NOT currently in, which is most of the
                times anyone wants one. */}
            <MenuItem
              icon={<Copy />}
              onClick={() => choose(() => copyId(chat.id, "Chat ID"))}
            >
              Copy chat ID
            </MenuItem>
            <div className="my-1 h-px bg-line" />
            <ReadOnlyDisabled><PauseChatMenuItem chatId={chat.id} onDone={() => choose(() => {})} /></ReadOnlyDisabled>
            <MenuItem
              icon={<Activity />}
              title={
                processCount
                  ? `${processCount} process${processCount === 1 ? "" : "es"} across this chat branch`
                  : "No running processes"
              }
              onClick={() => choose(() => openOverlay("processes"))}
            >
              {processCount
                ? `Running processes (${processCount})…`
                : "No running processes"}
            </MenuItem>
            <ReadOnlyDisabled>
            <MenuItem
              icon={<Skull />}
              className={cn(
                processCount > 0 &&
                  "!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger",
              )}
              disabled={processCount === 0 || killing}
              title={processCount ? killTip : "No processes to kill"}
              onClick={() => choose(() => void onKillProcesses())}
            >
              {processCount
                ? `Kill branch processes (${processCount})`
                : "No processes to kill"}
            </MenuItem>
            <div className="my-1 h-px bg-line" />
            <MenuItem
              icon={<Trash2 />}
              className="!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger"
              onClick={() => choose(() => setConfirmDelete(true))}
            >
              Delete chat
            </MenuItem>
            </ReadOnlyDisabled>
          </div>
        );
      }}
    </Popover>
  );
}
