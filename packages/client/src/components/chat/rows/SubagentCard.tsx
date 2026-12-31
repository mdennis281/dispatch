import { memo } from "react";
import { ChevronRight } from "lucide-react";
import { RowShell } from "./RowShell.js";
import type { SubagentRun } from "../../../lib/subagentRuns.js";
import { openAgentRun, useRunElapsed } from "../../../stores/agentRun.js";
import {
  AgentGlyph,
  RunMeta,
  RunProgressRail,
  RunState,
  runTitle,
} from "../../agents/runVisuals.js";
import { cn } from "../../../lib/cn.js";

export interface SubagentCardProps {
  run: SubagentRun;
}

/**
 * A subagent's anchor in the transcript: a LIVE STATUS CARD, not an expander.
 *
 * The old card nested the subagent's entire sub-transcript inline, which buried
 * a 40-step run inside the parent's scroll and made the two threads hard to tell
 * apart. Now the run gets its own surface (the inspector) and this card is what
 * the chat shows in its place: the task, how it's going, and what it's doing right
 * now — one click from the full run.
 *
 * The task leads and gets the full width, wrapping to a second line on a phone.
 * It used to come last, after "subagent" and three chips, so a row of parallel
 * runs read as identical cards.
 */
export const SubagentCard = memo(function SubagentCard({ run }: SubagentCardProps) {
  const live = run.status === "running";
  const elapsed = useRunElapsed(run.startedAt, run.durationMs, live);

  return (
    <RowShell gutter={<AgentGlyph status={run.status} />}>
      <button
        onClick={() => openAgentRun(run.chatId, run.id)}
        className={cn(
          "group/run @container/run block w-full overflow-hidden rounded-md border text-left transition-colors",
          // Violet is this card's identity colour — a subagent is the app
          // acting on your behalf. Liveness stays amber, but only on the pulse
          // dot below: if the whole card went amber too, the transcript would
          // have no colour left to mean "this one needs YOU".
          live
            ? "border-accent-2-line/70 bg-accent-2-ghost/25 hover:bg-accent-2-ghost/40"
            : run.status === "failed"
              ? "border-danger-ghost bg-danger-ghost/20 hover:bg-danger-ghost/30"
              : "border-line bg-panel-2/60 hover:bg-panel-2",
        )}
      >
        <div className="flex min-w-0 items-start gap-2 px-2.5 pt-2">
          <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm font-medium leading-5 text-primary">
            {runTitle(run)}
          </span>
          <span className="flex h-5 shrink-0 items-center gap-1.5">
            <RunState status={run.status} elapsed={elapsed} />
            <ChevronRight className="size-3.5 text-faint transition-colors group-hover/run:text-accent-2-hi" />
          </span>
        </div>

        {/* live activity — what it is doing right now */}
        {live && run.latest && (
          <div className="mt-1 flex min-w-0 items-center gap-1.5 px-2.5">
            <span className="size-1 shrink-0 rounded-full bg-accent cm-anim-pulse" />
            <span className="min-w-0 truncate cm-mono !text-2xs text-accent-2-hi/90">
              {run.latest}
            </span>
          </div>
        )}

        <div className="mt-1 flex min-w-0 items-center gap-4 px-2.5 pb-2">
          <RunMeta run={run}>
            {run.childRunIds.length > 0 && (
              <span className="shrink-0">+{run.childRunIds.length} nested</span>
            )}
          </RunMeta>
          {/* Dropped in a narrow card (a phone, or beside a side pane): there it
              only took width from the names, and the inspector shows it anyway. */}
          <RunProgressRail
            run={run}
            className="min-w-0 flex-1 justify-end @max-lg/run:hidden"
          />
        </div>
      </button>
    </RowShell>
  );
});
