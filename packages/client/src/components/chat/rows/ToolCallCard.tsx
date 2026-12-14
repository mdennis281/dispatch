import { memo, useMemo, useState } from "react";
import { ChevronRight, Check, X, FileDiff, FileCode2, Square, Moon } from "lucide-react";
import type { ToolUseRow, ToolResultRow, TaskStatusRow } from "@dispatch/shared";
import { RowShell } from "./RowShell.js";
import { toolIcon } from "../toolIcon.js";
import { MediaGroup } from "./MediaGroup.js";
import { PlanBody, parsePlan } from "./PlanCard.js";
import { ackTaskId } from "../../../lib/subagentRuns.js";
import { Chip } from "../../ui/Chip.js";
import { Spinner } from "../../ui/Spinner.js";
import { cn } from "../../../lib/cn.js";
import { parseMcpName, toolLabel, dur, safeJson, kb } from "../../../lib/format.js";
import { hydrateFullRows } from "../../../stores/index.js";
import { useChats } from "../../../stores/chats.js";
import { usePanels } from "../../../stores/panels.js";
import { toolFileTarget, openCodeViewer } from "../../monaco/index.js";
import { mergeImages, recoverResultMedia, BROWSER_MCP_SERVERS, type BrowserMcpServer } from "@dispatch/shared";
import { WatchLiveButton } from "../../browser/BrowserBadge.js";

/**
 * The raw tool-result payload (string as mono block, object as JSON).
 *
 * Media is deliberately NOT rendered here — the card shows it above, expanded
 * or not, so a screenshot isn't something you have to go looking for. What this
 * uses the recovery pass for is the OTHER half of its job: replacing an inline
 * payload with a short placeholder, so a result carrying 4 MB of base64 doesn't
 * get poured into a `<pre>` and lock up the tab.
 */
function ResultBody({ content }: { content: unknown }) {
  const sanitized = useMemo(() => recoverResultMedia(content).content, [content]);
  if (content === undefined || content === null) {
    return <span className="text-faint">— no output —</span>;
  }
  const text = typeof sanitized === "string" ? sanitized : safeJson(sanitized);
  return <pre className="whitespace-pre-wrap break-words cm-mono text-secondary">{text}</pre>;
}

/** Trailing "…still loading the rest" hint under a clipped payload. */
function ClippedNote({ bytes }: { bytes?: number }) {
  return (
    <div className="mt-1.5 flex items-center gap-1.5 text-2xs text-faint">
      <Spinner size={9} />
      <span>Loading the full payload{bytes ? ` (${kb(bytes)})` : ""}…</span>
    </div>
  );
}

export interface ToolCallCardProps {
  use: ToolUseRow;
  result?: ToolResultRow;
  /**
   * The SDK's settle verdict, when this call was sent to the BACKGROUND. Such a
   * call answers in milliseconds with a launch ack and keeps running, so its own
   * `result` says nothing about whether the work finished — this does.
   */
  task?: TaskStatusRow;
  defaultOpen?: boolean;
}

/**
 * A collapsible, pretty tool/MCP invocation card (args + result + timing).
 *
 * Memoized: a transcript is mostly these, and re-rendering them all on every
 * store change was a large part of the long-chat lag.
 *
 * The transcript ships LEAN (see server/services/transcript-lean.ts) — a big
 * `input`/`content` arrives clipped to a preview and flagged, because a collapsed
 * card never shows it. The first expand fetches the verbatim rows and the store
 * swaps them in place, so the payload is paid for only when it's actually read.
 */
export const ToolCallCard = memo(function ToolCallCard({
  use,
  result,
  task,
  defaultOpen = false,
}: ToolCallCardProps) {
  const [open, setOpen] = useState(defaultOpen);
  const mcp = parseMcpName(use.name);
  const browserServer = mcp && (BROWSER_MCP_SERVERS as readonly string[]).includes(mcp.server)
    ? (mcp.server as BrowserMcpServer)
    : null;
  // Clipped payloads still on the wire — fetched on first expand.
  const clipped = Boolean(use.inputOmitted) || Boolean(result?.contentOmitted);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && clipped) {
      const ids: string[] = [];
      if (use.inputOmitted) ids.push(use.id);
      if (result?.contentOmitted) ids.push(result.id);
      void hydrateFullRows(use.chatId, ids);
    }
  };
  // Backgrounded: the ack printed a task id, so this call's own result is a
  // receipt, not an outcome. It stays live until a settle verdict lands.
  const backgrounded = !!result && (!!task || !!ackTaskId(result));
  const running = !result || (backgrounded && !task);
  const errored =
    task?.status === "failed" || (!backgrounded && (result?.isError || result?.ok === false));

  // A file this tool touched → offer to open it in the Monaco preview/diff.
  // Gated (offered only when a worktree can serve it), never a dead click.
  const chat = useChats((s) => s.byId[use.chatId]);
  const worktrees = usePanels((s) => s.worktrees);
  const fileTarget = toolFileTarget(use, chat, worktrees);

  const status = running ? (
    <Chip tone="accent" icon={backgrounded ? <Moon /> : <Spinner size={9} />}>
      {backgrounded ? "in background" : "running"}
    </Chip>
  ) : errored ? (
    <Chip tone="danger" icon={<X />}>failed</Chip>
  ) : task?.status === "stopped" ? (
    <Chip tone="muted" icon={<Square />}>stopped</Chip>
  ) : (
    <Chip tone="success" icon={<Check />}>ok</Chip>
  );

  // Media to show on the CARD ITSELF, without expanding it. The server's own
  // refs plus anything recovered from a stored result it didn't recognize at
  // the time — merged so a current screenshot doesn't render twice.
  const headlineImages = useMemo(
    () => mergeImages(result?.images, recoverResultMedia(result?.content).images),
    [result?.images, result?.content],
  );

  const command = typeof use.input.command === "string" ? use.input.command : undefined;
  // ExitPlanMode's argument IS a markdown document — render it as one.
  // (skipped while the input is still clipped — a half-plan would render as
  // broken markdown; the first expand hydrates it and this lights up.)
  const plan = use.name === "ExitPlanMode" && !use.inputOmitted ? parsePlan(use.input) : null;

  return (
    <RowShell
      gutter={
        <span
          className={cn(
            "flex size-6 items-center justify-center rounded-md ring-1 [&_svg]:size-3.5",
            mcp
              ? "bg-accent-ghost text-accent-hi ring-accent-line"
              : "bg-panel-2 text-secondary ring-line",
          )}
        >
          {toolIcon(use.name)}
        </span>
      }
    >
      <div className="@container/toolrow overflow-hidden rounded-md border border-line bg-panel-2/60">
        <div className="flex items-center">
          <button
            onClick={toggle}
            className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-hover"
          >
            <ChevronRight
              className={cn("size-3 shrink-0 text-faint transition-transform", open && "rotate-90")}
            />
            {/* The name truncates and the MCP chip drops out in a narrow row
                (a phone, or the transcript beside a side pane): both used to
                hold their full width, so the duration and status chip on the
                right were drawn over each other and clipped at the edge. The
                label already names the server, so the chip is the one to lose. */}
            {/* Narrower still — the transcript squeezed between the sidebar,
                the right panel and an open browser pane at 1280px is ~240px —
                even the name truncated to "play…" on every row, which made the
                rows indistinguishable. The server prefix goes first (the
                gutter icon and the expanded body still name it), then the
                duration, so what is left is the tool itself. */}
            <span className="min-w-0 truncate text-sm font-semibold text-primary" title={toolLabel(use.name)}>
              {mcp ? (
                <>
                  <span className="@max-sm/toolrow:hidden">{mcp.server} › </span>
                  {mcp.tool}
                </>
              ) : (
                toolLabel(use.name)
              )}
            </span>
            {mcp && (
              <Chip tone="agent" className="shrink-0 @max-md/toolrow:hidden">
                MCP · {mcp.server}
              </Chip>
            )}
            {command && !open && (
              <span className="min-w-0 truncate cm-mono !text-xs text-muted">{command}</span>
            )}
            <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">
              {/* A backgrounded call's own durationMs times the ACK, not the work. */}
              {(task?.durationMs ?? (backgrounded ? undefined : result?.durationMs)) !==
                undefined && (
                <span className="cm-mono !text-2xs text-faint @max-xs/toolrow:hidden">
                  {dur((task?.durationMs ?? result?.durationMs)!)}
                </span>
              )}
              {status}
            </span>
          </button>
          {browserServer && <WatchLiveButton chatId={use.chatId} server={browserServer} />}
          {fileTarget && (
            <button
              onClick={() => openCodeViewer(fileTarget)}
              title={fileTarget.mode === "diff" ? "Open diff vs main" : "Open file"}
              className="mr-1.5 inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-transparent px-1.5 py-1 text-xs text-muted transition-colors hover:bg-active hover:text-primary [&_svg]:size-3.5"
            >
              {fileTarget.mode === "diff" ? <FileDiff /> : <FileCode2 />}
              Open
            </button>
          )}
        </div>

        {headlineImages.length > 0 && (
          <MediaGroup
            chatId={use.chatId}
            assets={headlineImages}
            className="border-t border-line-soft px-3 py-2.5"
          />
        )}

        {open && (
          <div className="cm-anim-rise space-y-2 border-t border-line-soft px-3 py-2.5">
            <div>
              <div className="mb-1 text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
                {plan ? "Plan" : command ? "Command" : "Arguments"}
              </div>
              {plan ? (
                <PlanBody plan={plan.plan} allowedPrompts={plan.allowedPrompts} />
              ) : (
                <div className="cm-scroll max-h-40 overflow-auto rounded-[5px] border border-line-soft bg-inset px-2.5 py-2">
                  {command ? (
                    <pre className="whitespace-pre-wrap break-words cm-mono text-secondary">
                      <span className="select-none text-faint">$ </span>
                      {command}
                    </pre>
                  ) : (
                    <pre className="whitespace-pre-wrap break-words cm-mono text-secondary">
                      {safeJson(use.input)}
                    </pre>
                  )}
                  {use.inputOmitted && <ClippedNote />}
                </div>
              )}
            </div>
            {task?.summary && (
              <div>
                <div className="mb-1 text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
                  Background outcome
                  {task.toolUses !== undefined && (
                    <span className="ml-1.5 font-normal normal-case tracking-normal text-faint">
                      {task.toolUses} tool call{task.toolUses === 1 ? "" : "s"}
                    </span>
                  )}
                </div>
                <p className="rounded-[5px] border border-line-soft bg-inset px-2.5 py-2 text-xs text-secondary">
                  {task.summary}
                </p>
              </div>
            )}
            {result && (
              <div>
                <div className="mb-1 text-2xs font-semibold uppercase tracking-[0.08em] text-faint">
                  Result
                  {result.contentOmitted && result.contentBytes !== undefined && (
                    <span className="ml-1.5 font-normal normal-case tracking-normal text-faint">
                      {kb(result.contentBytes)}
                    </span>
                  )}
                </div>
                <div
                  className={cn(
                    "cm-scroll max-h-48 overflow-auto rounded-[5px] border px-2.5 py-2",
                    errored ? "border-danger-ghost bg-danger-ghost/40" : "border-line-soft bg-inset",
                  )}
                >
                  <ResultBody content={result.content} />
                  {result.contentOmitted && <ClippedNote bytes={result.contentBytes} />}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </RowShell>
  );
});
