import { useMemo, useState } from "react";
import type { Chat } from "@dispatch/shared";
import { isChatWorking } from "../../stores/chats.js";
import { useChatProcesses, branchProcessCount, branchChatIds } from "../../stores/chatProcesses.js";
import { canReapBranch } from "../layout/rowMarkers.js";

/** What a chat and the chats folded under it are holding, and the kill that ends it. */
export function useBranchProcesses(chat: Chat, childChats: Chat[]) {
  // OS processes this branch is holding — the session subprocess, every MCP
  // server under it, and any background shell it started, summed across the
  // chats folded into the row. Per-row subscription like `activityAt`
  // above: one poll updates every row, and only the rows whose number moved
  // re-render.
  // `useMemo` over the STORE'S OWN reference, never a selector that computes.
  // `branchProcessCount` returns a fresh `{session, shells}` every call, and a
  // zustand selector is compared with `Object.is` — so as a selector this hands
  // `useSyncExternalStore` a new snapshot on every check, never converges, and
  // takes the whole app down with `Minified React error #185`. Not theoretical:
  // it did, the first time this returned an object instead of a number. Same
  // trap `useProjectChatTree` documents, and `stores/prs.ts` explains at length.
  const procByChat = useChatProcesses((s) => s.byChat);
  const procs = useMemo(
    () => branchProcessCount(procByChat, chat.id, childChats),
    [procByChat, chat.id, childChats],
  );
  const processCount = procs.session + procs.shells;
  const killProcesses = useChatProcesses((s) => s.kill);
  const [killing, setKilling] = useState(false);
  // Is anything on this branch mid-turn? `isChatWorking`, not
  // `status === "running"`: `waiting` is a tool blocked on work elsewhere, and
  // a `watch_pr` parked on a PR for ten minutes is the longest stretch a kill
  // could interrupt. Both the tip below and the tray's reap button read this
  // one definition — two spellings of "busy" a line apart is a bug waiting.
  const branchWorking =
    isChatWorking(chat.status) || childChats.some((c) => isChatWorking(c.status));
  // A LABEL, not an explanation. These sit on hover over a 24px button in a
  // narrow column, and a sentence there is a paragraph floating over the
  // sidebar — the rationale belongs in Settings → Context, which is where the
  // policy is actually set. The one thing worth interrupting for is that a turn
  // is mid-flight, because that is the only part which is not recoverable.
  //
  // "in flight", not "running": `branchWorking` counts `waiting` and `queued`
  // too, and a tip that names the STATUS would be wrong for the case it exists
  // for — the ten-minute `watch_pr` reads `waiting`, and someone who checked
  // the row and saw no "Running" would take the warning as stale. Only the
  // menu ever shows this half now; the tray's button is gated on the branch
  // being at rest, so its tip is always the short one.
  const killTip = branchWorking
    ? `End ${processCount} processes — interrupts a turn in flight`
    : `End ${processCount} processes`;

  // The tray's one-click reap, offered only for a branch holding processes with
  // nothing left running them. See `canReapBranch` for why the busy case is
  // deliberately menu-only.
  const reapable = canReapBranch(procs, chat.status, childChats);

  const onKillProcesses = async (): Promise<void> => {
    if (killing) return;
    setKilling(true);
    try {
      await killProcesses(branchChatIds(chat.id, childChats));
    } finally {
      setKilling(false);
    }
  };

  return { procs, processCount, killing, killTip, reapable, onKillProcesses };
}

export type BranchProcesses = ReturnType<typeof useBranchProcesses>;
