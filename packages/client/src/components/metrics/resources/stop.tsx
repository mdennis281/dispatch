/** Stopping a chat's processes, or single ones, and saying what that did. */
import { useState, type ReactNode } from "react";
import { CircleStop } from "lucide-react";
import { api } from "../../../lib/api.js";
import { useChatProcesses } from "../../../stores/chatProcesses.js";
import { useChats } from "../../../stores/chats.js";
import { useNotices } from "../../../stores/notices.js";
import { useResources } from "../../../stores/resources.js";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";

export const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "es"}`;

/** What a kill did, in words. Spared programs are the surprise, so they are said. */
export function killSummary({ freed, spared }: { freed: number; spared: number }): {
  text: string;
  detail?: string;
} {
  return {
    text: freed ? `Stopped ${plural(freed, "process")}` : "Nothing was stopped",
    ...(spared
      ? {
          // Not always a window: where the system can't say, the server keeps
          // anything detached, and it always keeps an update in progress.
          detail: `Left ${plural(spared, "process")} running that may have a window open or be updating Dispatch. Close the window, or stop ${spared === 1 ? "it" : "them"} one at a time from the chat's process list.`,
        }
      : {}),
  };
}

async function reread(): Promise<void> {
  const { refreshSnapshot, refreshProcesses } = useResources.getState();
  await Promise.all([refreshSnapshot(), refreshProcesses()]);
}

export async function stopChat(chatId: string): Promise<void> {
  // A queued chat is listed for what its last turn left behind. Clearing that must
  // not also throw away the message it is waiting to run.
  const queued = useChats.getState().byId[chatId]?.status === "queued";
  const res = await useChatProcesses.getState().kill([chatId], queued);
  const push = useNotices.getState().push;
  if (!res) push({ level: "error", text: "Couldn't stop this chat's processes" });
  else push({ level: res.spared ? "warn" : "info", ...killSummary(res) });
  await reread();
}

export async function stopProcesses(ids: string[]): Promise<void> {
  const push = useNotices.getState().push;
  try {
    const { stopped, failed } = await api.resources.stop(ids);
    const why = [...new Set(failed.map((f) => f.error))].join(" ");
    push({
      level: failed.length ? "warn" : "info",
      text: stopped.length ? `Stopped ${plural(stopped.length, "process")}` : "Nothing was stopped",
      detail: failed.length ? `${plural(failed.length, "process")} not stopped. ${why}` : undefined,
    });
  } catch (err) {
    push({
      level: "error",
      text: ids.length === 1 ? "Couldn't stop the process" : "Couldn't stop the processes",
      detail: err instanceof Error ? err.message : undefined,
    });
  }
  await reread();
}

function useStop(run: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  return {
    disabled: busy,
    onClick: () => {
      setBusy(true);
      void run().finally(() => setBusy(false));
    },
  };
}

export function StopButton({ run, children }: { run: () => Promise<void>; children: ReactNode }) {
  return (
    <Button variant="danger" leftIcon={<CircleStop />} {...useStop(run)}>
      {children}
    </Button>
  );
}

export function StopIcon({ run, tip }: { run: () => Promise<void>; tip: string }) {
  return (
    <IconButton
      tip={tip}
      className="shrink-0 hover:!bg-danger/15 hover:!text-danger"
      {...useStop(run)}
    >
      <CircleStop />
    </IconButton>
  );
}
