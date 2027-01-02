/**
 * One account's connections, for an owner: a line that answers "are they using
 * it, and from where", and every session behind it.
 */
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import type { AuthAccountActivity } from "@dispatch/shared";
import { relTime } from "../../lib/format.js";
import { RowButton } from "../ui/RowButton.js";
import { SessionDetail, SessionRow } from "./SessionList.js";

/** "Last connected 2h ago · 2 active sessions · 10.0.0.5, 203.0.113.9" */
export function activityLine({ lastSeenAt, sessions }: AuthAccountActivity): string {
  if (!lastSeenAt) return "Never connected";
  const ips = [...new Set(sessions.flatMap((s) => s.ip ?? []))];
  const shown = ips.slice(0, 3).join(", ") + (ips.length > 3 ? ` +${ips.length - 3}` : "");
  const count = sessions.length === 0 ? "No active sessions"
    : `${sessions.length} active session${sessions.length === 1 ? "" : "s"}`;
  return [`Last connected ${relTime(lastSeenAt)}`, count, shown].filter(Boolean).join(" · ");
}

export function AccountActivity({ activity, username, onRevoke }: {
  activity: AuthAccountActivity;
  username: string;
  onRevoke: (id: string) => Promise<void>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const { sessions, ended, endedCount } = activity;
  const live = sessions.find((s) => s.id === openId);
  const open = live ?? ended.find((s) => s.id === openId);

  if (!activity.lastSeenAt) return <p className="mt-1 text-2xs text-faint">{activityLine(activity)}</p>;
  return <div className="mt-1">
    <RowButton
      aria-expanded={expanded}
      aria-label={`Sessions of @${username}: ${activityLine(activity)}`}
      className="flex max-w-full items-center gap-1 text-left text-2xs text-muted hover:text-secondary"
      onClick={() => setExpanded(!expanded)}
    >
      <ChevronRight className={`size-3 shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`} />
      <span className="min-w-0 break-words">{activityLine(activity)}</span>
    </RowButton>
    {expanded && <div className="mt-1 space-y-0.5 border-l border-line pl-2">
      {sessions.map((session) => <SessionRow
        key={session.id}
        session={session}
        onOpen={() => setOpenId(session.id)}
        onRevoke={() => void onRevoke(session.id)}
      />)}
      {ended.length > 0 && <p className="px-2 pt-1.5 text-2xs text-faint">
        {endedCount > ended.length ? `Ended sessions · latest ${ended.length} of ${endedCount}` : "Ended sessions"}
      </p>}
      {ended.map((session) => <SessionRow key={session.id} session={session} ended onOpen={() => setOpenId(session.id)} />)}
    </div>}
    {open && <SessionDetail
      session={open}
      account={`@${username}`}
      ended={!live}
      onClose={() => setOpenId(null)}
      {...(live ? { onRevoke: () => { setOpenId(null); void onRevoke(open.id); } } : {})}
    />}
  </div>;
}
