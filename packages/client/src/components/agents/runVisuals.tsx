/**
 * Shared visual vocabulary for subagent runs, so a run reads identically in the
 * transcript card, the Agents rail and the inspector: one status colour, one
 * glyph, one progress rail.
 */
import type { ReactNode } from "react";
import { Bot, Check, X, Square, Wrench } from "lucide-react";
import type { Effort } from "@dispatch/shared";
import { runDuration, type RunStatus, type SubagentRun } from "../../lib/subagentRuns.js";
import { Chip } from "../ui/Chip.js";
import { Spinner } from "../ui/Spinner.js";
import { cn } from "../../lib/cn.js";

/**
 * How a run is going and how long it took, as one mark: `✓ 6:59`.
 *
 * Status and duration used to be separate — a filled pill in one corner, a
 * clock in the other — and the pill said "done" on nearly every card. The two
 * usual states are now just an icon by the time; only an outcome worth stopping
 * for (failed, stopped) spends a word.
 */
export function RunState({ status, elapsed }: { status: RunStatus; elapsed: number }) {
  const icon =
    status === "running" ? (
      <Spinner size={10} />
    ) : status === "failed" ? (
      <X />
    ) : status === "stopped" ? (
      <Square />
    ) : (
      <Check className="text-success" />
    );
  const spelled = status === "failed" || status === "stopped";
  return (
    <span
      title={status}
      className={cn(
        // `relative` contains the `sr-only` word below, which is absolute: without
        // it, runs below the fold of the Agents panel gave the whole app shell
        // overflow that a `scrollIntoView` could then scroll off-screen.
        "relative inline-flex shrink-0 items-center gap-1 text-2xs [&_svg]:size-3",
        status === "running"
          ? "text-accent-hi"
          : status === "failed"
            ? "text-danger"
            : "text-muted",
      )}
    >
      {icon}
      <span className={cn(!spelled && "sr-only")}>{status}</span>
      <span className="cm-mono !text-2xs tabular-nums">{runDuration(elapsed)}</span>
    </span>
  );
}

/** The subagent avatar — accent-tinted while live, quiet once finished. */
export function AgentGlyph({
  status,
  size = 6,
  className,
}: {
  status: RunStatus;
  size?: 5 | 6 | 7;
  className?: string;
}) {
  const box = size === 5 ? "size-5" : size === 7 ? "size-7" : "size-6";
  const svg = size === 5 ? "[&_svg]:size-3" : "[&_svg]:size-3.5";
  return (
    <span
      className={cn(
        "flex items-center justify-center rounded-md ring-1",
        box,
        svg,
        status === "failed"
          ? "bg-danger-ghost/50 text-danger ring-danger-ghost"
          : status === "running"
            ? "bg-accent-ghost text-accent-hi ring-accent-line"
            : "bg-panel-2 text-muted ring-line",
        className,
      )}
    >
      <Bot />
    </span>
  );
}

/**
 * A compact bar of the run's steps — one tick per step, coloured by outcome.
 * Reads as "shape of the run" at a glance: how long, how much failed, where it
 * is now. Ticks are capped so a 200-step run stays one line.
 */
export function RunProgressRail({
  run,
  max = 28,
  className,
}: {
  run: SubagentRun;
  max?: number;
  className?: string;
}) {
  if (run.steps.length === 0) {
    return (
      <div className={cn("flex h-1 gap-px", className)}>
        <span className="h-full w-6 rounded-full bg-line" />
      </div>
    );
  }
  // Keep the TAIL: on a live run the recent steps are the interesting ones.
  const shown = run.steps.slice(-max);
  return (
    // Ticks are CAPPED and left-aligned, never stretched to fill: a 3-step run
    // must read as "three steps", not as a progress bar sitting at 33%.
    <div className={cn("flex h-1 items-stretch gap-px", className)} aria-hidden>
      {shown.map((step) => {
        const failed =
          step.kind !== "message" &&
          (step.result?.isError || step.result?.ok === false);
        const pending = step.kind !== "message" && step.pending;
        return (
          <span
            key={step.id}
            className={cn(
              "h-full min-w-[2px] max-w-[7px] flex-1 rounded-full",
              failed
                ? "bg-danger"
                : pending
                  ? "bg-accent cm-anim-pulse"
                  : step.kind === "message"
                    ? "bg-line-strong"
                    : "bg-accent/60",
            )}
          />
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ effort */

/** The effort ladder, low → max. Index = how many bars the meter fills. */
export const EFFORT_LADDER: Effort[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * A five-tick meter for a reasoning-effort level.
 *
 * Effort is ordinal, so it reads far faster as a filled ladder than as a word —
 * and next to a run's agent + model it answers "how hard is this thing thinking"
 * without the eye having to parse text. Accent from `high` up, quiet below, so a
 * rail of runs shows the expensive ones at a glance.
 */
export function EffortMeter({ effort, className }: { effort: Effort; className?: string }) {
  const filled = EFFORT_LADDER.indexOf(effort) + 1;
  const loud = filled >= 3;
  return (
    <span className={cn("inline-flex items-end gap-px", className)} aria-hidden>
      {EFFORT_LADDER.map((level, i) => (
        <span
          key={level}
          className={cn(
            "w-[2px] rounded-[1px]",
            i < filled ? (loud ? "bg-accent" : "bg-muted") : "bg-line-strong",
          )}
          // A ladder, not a bar chart: each tick is taller than the last.
          style={{ height: `${3 + i * 1.5}px` }}
        />
      ))}
    </span>
  );
}

/**
 * The effort a thread ran at. `source` distinguishes a level the runtime
 * reported from the chat's own pick, because a subagent CAN differ from its
 * parent — an agent definition may pin its own, and a model that doesn't support
 * the requested level is silently downgraded.
 */
export function EffortChip({
  effort,
  label = "effort",
  className,
}: {
  effort: Effort;
  label?: string;
  className?: string;
}) {
  return (
    <Chip
      tone="muted"
      icon={<EffortMeter effort={effort} />}
      className={cn("shrink-0", className)}
      title={`${label}: ${effort}`}
    >
      {effort}
    </Chip>
  );
}

/**
 * What to call a run. The task it was given, because five parallel runs are
 * usually five `general-purpose` agents and the type tells none of them apart.
 */
export function runTitle(run: SubagentRun): string {
  return run.description ?? run.agentType;
}

/**
 * WHO ran and HOW, as one quiet line: agent type, model, effort, tool count.
 * Shared so the transcript card, the rail and the inspector never drift apart on
 * what a run "is".
 *
 * Plain text, not chips. As chips these could not shrink, so on a phone they
 * were drawn straight over the task description and the status beside them. Here
 * the two long names truncate and everything else keeps its width.
 */
export function RunMeta({
  run,
  children,
  className,
}: {
  run: SubagentRun;
  /** Extra facts for one surface, appended after the shared ones. */
  children?: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-2.5 text-2xs text-faint [&_svg]:size-3",
        className,
      )}
    >
      {/* Already the title when the run came with no description. */}
      {run.description && (
        <span className="min-w-0 truncate text-accent-2-hi" title={run.agentType}>
          {run.agentType}
        </span>
      )}
      {run.model && (
        <span className="min-w-0 truncate" title={`model: ${run.model}`}>
          {run.model.replace(/^claude-/, "")}
        </span>
      )}
      {run.effort && (
        <span
          className="inline-flex shrink-0 items-center gap-1"
          title={`ran at effort: ${run.effort}`}
        >
          <EffortMeter effort={run.effort} />
          {run.effort}
        </span>
      )}
      <span
        className="inline-flex shrink-0 items-center gap-1 tabular-nums"
        title={`${run.toolCount} tool call${run.toolCount === 1 ? "" : "s"}`}
      >
        <Wrench />
        {run.toolCount}
      </span>
      {children}
    </span>
  );
}
