/**
 * Chats with no turn running that are using CPU anyway.
 *
 * The most useful thing on the page: this is work nobody is waiting for, usually
 * a headless browser a finished turn left behind, and it can be stopped at no
 * cost. Shown from the live reading, so what it lists is happening now.
 */
import { CircleCheck, TriangleAlert } from "lucide-react";
import type { ChatStatus } from "@dispatch/shared";
import { Button } from "../../ui/Button.js";
import { statusMeta } from "../../ui/StatusDot.js";
import { StopButton, stopChat, stopProcesses } from "./stop.js";
import { ROLE_LABEL, clusters, formatCores, type LiveUse } from "./usage-shape.js";

export interface ParkedChat {
  chatId: string;
  title: string;
  project?: string;
  status: ChatStatus | undefined;
  use: LiveUse;
}

export function ParkedCard({
  chats,
  open,
}: {
  chats: readonly ParkedChat[];
  open: (chatId: string) => void;
}) {
  if (!chats.length) {
    return (
      <p className="flex items-center gap-1.5 px-1 text-2xs text-muted">
        <CircleCheck className="size-3.5 shrink-0 text-success" />
        No chat is burning CPU without a turn running.
      </p>
    );
  }
  const total = chats.reduce((n, c) => n + (c.use.cpuPct ?? 0), 0) / 100;
  return (
    <section className="overflow-hidden rounded-lg border border-warn/40 bg-panel">
      <div className="flex items-start gap-2 bg-warn/10 px-3 py-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" />
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-primary">
            {formatCores(total)} cores are going to {chats.length === 1 ? "a chat" : `${chats.length} chats`} with no
            turn running
          </h3>
          <p className="text-2xs text-muted">
            Usually something an earlier turn left running. Stopping it keeps the conversation.
          </p>
        </div>
      </div>
      <ul className="divide-y divide-line-soft">
        {chats.map((c) => {
          const top = clusters(c.use.procs)[0]!;
          const where = top.label ? `${ROLE_LABEL[top.role]}, ${top.label}` : ROLE_LABEL[top.role];
          const part = c.use.cpuPct ? Math.round((100 * top.cpuPct) / c.use.cpuPct) : 0;
          return (
            <li key={c.chatId} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
              <span className="w-14 shrink-0 text-lg font-semibold leading-none text-primary">
                {formatCores((c.use.cpuPct ?? 0) / 100)}
                <span className="block pt-0.5 text-2xs font-normal text-faint">cores</span>
              </span>
              <div className="min-w-0 flex-1 basis-52">
                <Button variant="link" onClick={() => open(c.chatId)} className="max-w-full !px-0 !text-secondary">
                  <span className="truncate">{c.title}</span>
                </Button>
                <p className="truncate text-2xs text-muted">
                  {statusMeta(c.status).label}
                  {c.project && ` · ${c.project}`}
                  {` · ${part}% is ${top.name}${top.ids.length > 1 ? ` ×${top.ids.length}` : ""} (${where})`}
                </p>
              </div>
              <div className="flex shrink-0 gap-1.5">
                {top.ids.length < c.use.procs.length && (
                  <StopButton run={() => stopProcesses(top.ids)}>
                    Stop {top.name}
                    {top.ids.length > 1 && ` ×${top.ids.length}`}
                  </StopButton>
                )}
                <StopButton run={() => stopChat(c.chatId)}>Stop all {c.use.procs.length}</StopButton>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
