import { memo, useMemo, useState } from "react";
import { Check, Circle, Monitor, Server, SlidersHorizontal, SquareTerminal, TriangleAlert, X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { TaskStatusRow, TerminalRunHost, ToolResultRow, ToolUseRow } from "@dispatch/shared";
import { RowShell } from "./RowShell.js";
import { ResultMediaStrip } from "./ResultMediaStrip.js";
import { InlineCode } from "../CodeBlock.js";
import { ToolDetailModal, type ToolDetailState } from "../ToolDetailModal.js";
import { DispatchToolCard } from "./DispatchToolCard.js";
import { StateMark } from "./ToolCardBits.js";
import { Chip } from "../../ui/Chip.js";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { Spinner } from "../../ui/Spinner.js";
import { OverflowTooltip } from "../../ui/OverflowTooltip.js";
import { cn } from "../../../lib/cn.js";
import { dur } from "../../../lib/format.js";
import { ackTaskId } from "../../../lib/subagentRuns.js";
import { toolCallState } from "../../../lib/toolState.js";
import { hydrateToolCall } from "../../../stores/index.js";
import { displayResultText, shellGroupPresentation, type ShellLanguage } from "../../../lib/toolPresentations.js";
import { hostName, isRemoteHost, managedTerminalOf, shellHostOf, shellLanguageOn, shellOutput } from "../../../lib/shellHost.js";
import { useTerminals } from "../../../stores/terminals.js";
import {
  SHELL_FILTER_OPTIONS,
  presentationFilterCategory,
  useShellFilter,
} from "../../../lib/shellFilter.js";
import { ShellFilterModal } from "../ShellFilterModal.js";

export interface ShellRunEntry {
  use: ToolUseRow;
  result?: ToolResultRow;
  task?: TaskStatusRow;
}

function entryState({ result, task }: ShellRunEntry): ToolDetailState {
  return toolCallState(result, task);
}

function shellLabel(language: ShellLanguage, short = false): string {
  if (language === "powershell") return short ? "ps" : "PowerShell";
  return short ? "bash" : "Bash";
}

/** Where a command ran and in which shell. `host` is undefined while that is not known. */
interface RanIn {
  host: TerminalRunHost | undefined;
  language: ShellLanguage;
}

/** What a machine's name says on hover. */
function hostTitle(host: TerminalRunHost | undefined): string {
  if (!host) return "Not known where this ran";
  if (host.fallbackFrom) return `Ran on this machine, because ${host.fallbackFrom} was not available`;
  return isRemoteHost(host) ? `Ran on ${host.label}` : "Ran on this machine, where Dispatch runs";
}

/**
 * `garage-mac bash >`. The machine is named only in a group where there is more
 * than one it could be, and then on EVERY row: a row without a name would leave
 * the reader to guess which machine "unmarked" means.
 */
function Prompt({ ran, hostWidth }: { ran: RanIn; hostWidth: number }) {
  return (
    <span className="mr-2 flex shrink-0 items-center cm-mono !text-xs font-semibold text-accent-hi">
      {hostWidth > 0 && (
        <span
          title={hostTitle(ran.host)}
          style={{ width: `${hostWidth}ch` }}
          className={cn(
            "mr-2 truncate",
            ran.host?.fallbackFrom ? "text-warn" : isRemoteHost(ran.host) ? "text-info-hi" : "font-normal text-faint",
          )}
        >
          {hostName(ran.host)}
        </span>
      )}
      {/* As wide as "bash", so commands line up where the two shells mix. */}
      <span className={cn(hostWidth > 0 && "w-[4ch]")}>{shellLabel(ran.language, true)}</span>&nbsp;&gt;
    </span>
  );
}

/** The longest machine name drawn in full; the rest is on the tooltip. */
const MAX_HOST_CHARS = 18;

function ShellCommandPair({ entry, ran, hostWidth }: { entry: ShellRunEntry; ran: RanIn; hostWidth: number }) {
  const [detailOpen, setDetailOpen] = useState(false);
  const presentation = shellGroupPresentation(entry.use);
  if (!presentation || presentation.kind !== "shell") return null;

  const state = entryState(entry);
  const backgrounded = !!entry.result && (!!entry.task || !!ackTaskId(entry.result));
  const elapsed = entry.task?.durationMs ?? (backgrounded ? undefined : entry.result?.durationMs);
  const output = entry.result
    ? shellOutput(entry.use, entry.result) || "No output"
    : state === "running"
      ? "Waiting for output…"
      : "No output";
  const clipped = Boolean(entry.use.inputOmitted) || Boolean(entry.result?.contentOmitted);

  const inspect = () => {
    if (clipped) void hydrateToolCall(entry.use, entry.result);
    setDetailOpen(true);
  };

  return (
    <div
      data-row-id={entry.use.id}
      className={cn(
        "group/pair transition-colors duration-150 hover:bg-hover/20",
        hostWidth > 0 && "border-l-2",
        hostWidth > 0 && (ran.host?.fallbackFrom ? "border-warn" : isRemoteHost(ran.host) ? "border-info" : "border-transparent"),
      )}
    >
      <Button
        type="button"
        variant="ghost"
        onClick={inspect}
        className="group/send !flex !h-6 w-full min-w-0 justify-start gap-0 !rounded-none !border-0 px-2.5 text-left !font-normal hover:!bg-transparent active:translate-y-0"
      >
        <Prompt ran={ran} hostWidth={hostWidth} />
        <OverflowTooltip text={presentation.command} className="min-w-0 flex-1 !text-xs">
          <span className="block min-w-0 opacity-80 transition-[filter,opacity] duration-150 group-hover/send:brightness-125 group-hover/send:opacity-100 group-focus/send:brightness-125 group-focus/send:opacity-100">
            <InlineCode code={presentation.command} language={ran.language} />
          </span>
        </OverflowTooltip>
      </Button>

      <Button
        type="button"
        variant="ghost"
        onClick={inspect}
        className="group/receipt !grid !h-auto min-h-0 w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-3 !whitespace-normal !rounded-none !border-0 px-2.5 py-0.5 text-left !font-normal text-muted hover:!bg-transparent hover:text-secondary active:translate-y-0"
      >
        <span className="flex min-w-0 items-start gap-1.5">
          <OverflowTooltip
            text={output}
            lines={2}
            className={cn(
              "min-w-0 flex-1 whitespace-pre-wrap cm-mono !text-2xs leading-[1.35] opacity-75 transition-[color,opacity] duration-150 group-hover/receipt:text-primary group-hover/receipt:opacity-100 group-focus/receipt:text-primary group-focus/receipt:opacity-100",
              state === "running" && "italic text-faint",
              state === "failed" && "text-danger",
            )}
          />
          {state === "running" && <Spinner size={9} className="mt-0.5 shrink-0" />}
        </span>
        {state !== "running" && (
          <span className="flex min-w-12 items-center justify-end gap-1.5 pt-px cm-mono !text-2xs text-faint [&_svg]:size-3">
            {elapsed !== undefined && <span>{dur(elapsed)}</span>}
            <StateMark state={state} />
          </span>
        )}
      </Button>

      <ToolDetailModal
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        title="Shell exchange"
        description={[
          presentation.terminal ? `${presentation.terminal} terminal` : `${shellLabel(ran.language)} session`,
          ...(hostWidth > 0 ? [hostTitle(ran.host)] : []),
        ].join(" · ")}
        state={state}
        duration={dur(elapsed)}
        request={presentation.command}
        requestLabel="Input"
        // All of it: the row leaves out the lines about where the shell is.
        response={entry.result ? displayResultText(entry.result.content) || "No output" : output}
        responseLabel="Output"
        language={ran.language}
      />
    </div>
  );
}

/** A compact terminal transcript: prompt/input followed by its unprefixed receipt. */
export const ShellRunGroup = memo(function ShellRunGroup({
  entries,
  active = false,
}: {
  entries: ShellRunEntry[];
  active?: boolean;
}) {
  const [filterOpen, setFilterOpen] = useState(false);
  const chatId = entries[0]?.use.chatId ?? "";
  const filter = useShellFilter(chatId);
  const enabled = useMemo(() => new Set(filter.enabled), [filter.enabled]);
  const summary = useMemo(() => {
    const states = entries.map(entryState);
    if (states.includes("running")) return { tone: "accent" as const, label: "running", icon: <Spinner size={9} /> };
    if (states.includes("failed")) return { tone: "danger" as const, label: "failed", icon: <X /> };
    if (states.includes("stopped")) return { tone: "muted" as const, label: "stopped", icon: <Circle /> };
    return { tone: "success" as const, label: "ok", icon: <Check /> };
  }, [entries]);
  const terminals = useMemo(
    () => [...new Set(entries.map((entry) => {
      const presentation = shellGroupPresentation(entry.use);
      return presentation?.kind === "shell" ? presentation.terminal : undefined;
    }).filter(Boolean))],
    [entries],
  );
  const backends = useTerminals((s) => s.backends);
  // Only a running command needs its live terminal: a finished one's result says
  // where it ran, and the terminal of that name may since have moved.
  const liveTerminals = useTerminals(useShallow((s) => entries.map((entry) => {
    const name = entry.result ? undefined : managedTerminalOf(entry.use);
    return name ? s.byId[`${entry.use.chatId}::${name}`] : undefined;
  })));
  const ranIn = useMemo(() => entries.map((entry, i): RanIn | undefined => {
    const presentation = shellGroupPresentation(entry.use);
    if (presentation?.kind !== "shell") return undefined;
    const host = shellHostOf(entry.use, entry.result, liveTerminals[i]);
    return { host, language: shellLanguageOn(host, presentation.language, backends) };
  }), [entries, liveTerminals, backends]);
  const shells = ranIn.filter((ran) => ran !== undefined);
  const languages = [...new Set(shells.map((ran) => ran.language))];
  const lastRan = shells[shells.length - 1];
  // An install with one possible machine keeps the card it always had.
  const namesHosts = backends.length > 0 || shells.some((ran) => isRemoteHost(ran.host) || ran.host?.fallbackFrom);
  const hosts = namesHosts
    ? [...new Map(shells.filter((ran) => ran.host).map((ran) => [`${ran.host!.id}:${ran.host!.fallbackFrom ?? ""}`, ran.host!])).values()]
    : [];
  const hostWidth = namesHosts
    ? Math.min(MAX_HOST_CHARS, Math.max(0, ...shells.map((ran) => hostName(ran.host).length)))
    : 0;
  const headerLabel = languages.length === 1 ? shellLabel(languages[0]!) : "Shell";
  const visibleEntries = entries.filter((entry) => {
    const presentation = shellGroupPresentation(entry.use);
    return presentation ? enabled.has(presentationFilterCategory(presentation)) : true;
  });
  const collapseGroup = !active && visibleEntries.length === 0;

  return (
    <>
      <div className={cn(
        "grid transition-[grid-template-rows,opacity] duration-300 ease-[var(--ease-out)]",
        collapseGroup ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
      )}>
        <div className="min-h-0 overflow-hidden">
          <RowShell
            gutter={
              <span className="flex size-6 items-center justify-center rounded-md bg-inset text-secondary ring-1 ring-line [&_svg]:size-3.5">
                <SquareTerminal />
              </span>
            }
          >
            <div className="overflow-hidden rounded-md border border-line bg-inset shadow-[inset_0_1px_0_0_var(--p-line-soft)]">
        <div className="flex h-8 items-center gap-2 border-b border-line-soft px-2.5">
          <span className="flex items-center gap-1.5 cm-mono !text-xs font-semibold text-primary">
            <span className="size-1.5 rounded-full bg-danger/65" />
            <span className="size-1.5 rounded-full bg-warn/65" />
            <span className="size-1.5 rounded-full bg-success/65" />
            <span className="ml-1">{headerLabel}</span>
          </span>
          <span className="cm-mono !text-2xs text-faint">{entries.length} exchange{entries.length === 1 ? "" : "s"}</span>
          {hosts.map((host) => (
            <Chip
              key={`${host.id}:${host.fallbackFrom ?? ""}`}
              tone={host.fallbackFrom ? "warn" : isRemoteHost(host) ? "info" : "muted"}
              icon={host.fallbackFrom ? <TriangleAlert /> : isRemoteHost(host) ? <Server /> : <Monitor />}
              title={hostTitle(host)}
              // Every row names its machine, and a phone has no room for both.
              className="min-w-0 truncate max-sm:hidden"
            >
              {hostName(host)}{host.fallbackFrom ? " · fallback" : ""}
            </Chip>
          ))}
          {terminals.length === 1 && (
            // Says that it is the terminal's name: one called "mac" read as the machine.
            <Chip tone="muted" mono title="The terminal's name" className="min-w-0 truncate">
              {namesHosts ? `terminal: ${terminals[0]}` : terminals[0]}
            </Chip>
          )}
          <span className="ml-auto">
            <IconButton
              // Counted, never hardcoded: the list has already lost a category
              // (`pr`, now its own card) and a stale "of 7" is a lie the UI
              // tells with total confidence.
              tip={`Transcript visibility · ${filter.enabled.length} of ${SHELL_FILTER_OPTIONS.length} shown`}
              active={filter.enabled.length < SHELL_FILTER_OPTIONS.length}
              onClick={() => setFilterOpen(true)}
            >
              <SlidersHorizontal />
            </IconButton>
          </span>
        </div>
        <div>
          {entries.map((entry, index) => {
            const presentation = shellGroupPresentation(entry.use);
            const admitted = presentation ? enabled.has(presentationFilterCategory(presentation)) : true;
            const settledBehindActiveCommand = !admitted && active && index < entries.length - 1 && entryState(entry) !== "running";
            const collapsed = !admitted && !active;
            return (
              <div
                key={entry.use.id}
                className={cn(
                  "grid transition-[grid-template-rows,opacity] duration-300 ease-[var(--ease-out)]",
                  collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]",
                  settledBehindActiveCommand && "opacity-50",
                )}
              >
                <div className="min-h-0 overflow-hidden">
                  {presentation?.kind === "dispatch" ? (
                    <DispatchToolCard embedded use={entry.use} result={entry.result} task={entry.task} />
                  ) : (
                    <ShellCommandPair entry={entry} ran={ranIn[index] ?? { host: undefined, language: "bash" }} hostWidth={hostWidth} />
                  )}
                </div>
              </div>
            );
          })}
          {active && lastRan && summary.label !== "running" && (
            <div className="flex h-7 items-center px-2.5 cm-mono !text-xs" aria-label="Active shell prompt">
              <Prompt ran={lastRan} hostWidth={hostWidth} />
              {summary.label === "running" ? (
                <Spinner size={9} />
              ) : (
                <span className="h-3 w-1.5 bg-secondary cm-anim-pulse" />
              )}
            </div>
          )}
        </div>
        {/* A command that produced an image — a screenshot tool driven from the
            shell, a chart script that prints a data URL. */}
        <ResultMediaStrip
          chatId={chatId}
          results={entries.map((e) => e.result)}
          uses={entries.map((e) => e.use)}
        />
      </div>
          </RowShell>
        </div>
      </div>
      <ShellFilterModal open={filterOpen} onClose={() => setFilterOpen(false)} chatId={chatId} resolved={filter} />
    </>
  );
});
