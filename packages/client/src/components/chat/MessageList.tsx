import { memo, useCallback, useMemo, type ReactNode } from "react";
import type { ChatMessage, ToolResultRow } from "@dispatch/shared";
import type { SubagentRun } from "../../lib/subagentRuns.js";
import { findTaskStatus, indexTaskStatus } from "../../lib/subagentRuns.js";
import { useSubagentRuns } from "../../lib/useSubagentRuns.js";
import { UserRow } from "./rows/UserRow.js";
import { AssistantRow } from "./rows/AssistantRow.js";
import { ToolCallCard } from "./rows/ToolCallCard.js";
import { ToolSearchCard } from "./rows/ToolSearchCard.js";
import { isToolSearch, parseToolSearchCall } from "../../lib/toolSearch.js";
import { ShellRunGroup } from "./rows/ShellRunGroup.js";
import { FileRunGroup } from "./rows/FileRunGroup.js";
import { PrRunGroup } from "./rows/PrRunGroup.js";
import { IssueRunGroup } from "./rows/IssueRunGroup.js";
import { DispatchToolCard } from "./rows/DispatchToolCard.js";
import { ArtifactCard } from "../artifacts/ArtifactCard.js";
import { SubagentCard } from "./rows/SubagentCard.js";
import { ThinkingGroup } from "./rows/ThinkingGroup.js";
import { PermissionCard } from "./rows/PermissionCard.js";
import { ErrorSettleRow, NoticeRowView, ResultRowView, SystemRowView } from "./rows/MiscRows.js";
// Per-row, not per-transcript: a row this build can't render should cost you
// that row and name itself, rather than unmounting the app (see ErrorBoundary).
import { RowErrorBoundary } from "../ErrorBoundary.js";
import { LimitPausedCard } from "./rows/LimitPausedCard.js";
import { actions } from "../../lib/actions.js";
import {
  groupTranscriptRows,
  shellGroupPresentation,
  toolPresentation,
  artifactRefOf,
  type TranscriptItem,
} from "../../lib/toolPresentations.js";
import {
  continuedAssistantIds,
  isLimitNotice,
  stackThinkingAcrossHidden,
  undividedItemIndices,
} from "../../lib/messageGrouping.js";
import { presentationFilterCategory, useShellFilter } from "../../lib/shellFilter.js";
import { cn } from "../../lib/cn.js";
import { useChats } from "../../stores/chats.js";
import { useReadOnly } from "../../stores/auth.js";
import { ReadOnlyHint } from "../ui/ReadOnly.js";

/**
 * The row that explains a chat's current `failed`/`error` status, if it is in
 * the window: the newest errored turn result or error notice. A usage-limit
 * result is excluded — that one is a pause with its own card, not a failure.
 */
function currentErrorRowId(rows: ChatMessage[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.kind === "result" && r.isError && !isLimitNotice(r.result)) return r.id;
    if (r.kind === "notice" && r.level === "error") return r.id;
  }
  return undefined;
}

export type { StreamRow } from "../../stores/messages.js";

export interface MessageListProps {
  chatId: string;
  messages: ChatMessage[];
}

/**
 * Renders a transcript: pairs tool_use↔tool_result, folds cards, nests subagents.
 *
 * Deliberately holds NO live-stream state. The streaming tail is a sibling
 * component (see chat/StreamingTail.tsx) so a token delta re-renders one small
 * row instead of the entire history — with a long transcript that difference is
 * the whole ballgame, since each assistant row re-parses markdown and re-runs
 * Prism. For the same reason this component and every row it renders are
 * memoized: an append rebuilds the element tree, but untouched rows bail out.
 */
export const MessageList = memo(function MessageList({ chatId, messages }: MessageListProps) {
  const resultsByUse = useMemo(() => {
    const m = new Map<string, ToolResultRow>();
    for (const row of messages) {
      if (row.kind === "tool_result") m.set(row.toolUseId, row);
    }
    return m;
  }, [messages]);

  // Settle verdicts for BACKGROUNDED tool calls (a `Bash` sent to the background
  // answers its tool call with a launch ack in milliseconds and keeps running).
  // Without this the card would read "ok" while the command is still going.
  const taskStatus = useMemo(() => indexTaskStatus(messages), [messages]);

  // Subagent runs: rows a subagent produced tag themselves with the spawning Task
  // tool_use id (`parentToolUseId`). Those rows are lifted OUT of the transcript
  // entirely — the run gets its own surface (the inspector), and the chat shows
  // only the spawning card. Rows whose parent Task isn't in the window fall back
  // to root so a stray subagent row never vanishes.
  //
  // NOTE: with a WINDOWED transcript the parent Task row can be above the loaded
  // window — `toolUseIds` then won't contain it and the child renders at root,
  // which is the intended fallback (visible, just not grouped yet). Paging the
  // parent in folds them into its run.
  const runs = useSubagentRuns(chatId);
  const { roots, runsById } = useMemo(() => {
    const runsById = new Map<string, SubagentRun>();
    for (const run of runs) runsById.set(run.id, run);
    const toolUseIds = new Set<string>();
    for (const r of messages) if (r.kind === "tool_use") toolUseIds.add(r.toolUseId);
    const roots: ChatMessage[] = [];
    for (const r of messages) {
      const pid = "parentToolUseId" in r ? r.parentToolUseId : undefined;
      if (pid && toolUseIds.has(pid)) continue; // belongs to a run, not the chat
      roots.push(r);
    }
    return { roots, runsById };
  }, [messages, runs]);

  // Provider-specific tool names are normalized by presentation handlers. Only
  // handled shell calls take this grouped route; everything else reaches the
  // existing renderRow/ToolCallCard fallback unchanged.
  const grouped = useMemo(() => groupTranscriptRows(roots), [roots]);

  // Which grouped items the filter has collapsed to nothing. The groups hide
  // THEMSELVES (animated, and a shell run that is still active stays visible),
  // so this is a prediction of what is on screen, used only for the two
  // decisions below that depend on visual adjacency.
  const { enabled } = useShellFilter(chatId);
  const isHidden = useCallback(
    (item: TranscriptItem): boolean => {
      const shown = new Set(enabled);
      if (item.kind === "thinking") return !shown.has("thinking");
      if (item.kind !== "shell") return false;
      return item.rows.every((use) => {
        const presentation = shellGroupPresentation(use);
        return presentation ? !shown.has(presentationFilterCategory(presentation)) : false;
      });
    },
    [enabled],
  );

  // Reasoning separated only by filtered-out shell runs reads as one run of
  // reasoning, so it stacks across them. This is the one place the transcript's
  // SHAPE depends on the filter.
  const transcriptItems = useMemo(
    () => stackThinkingAcrossHidden(grouped, isHidden),
    [grouped, isHidden],
  );

  // Two messages from the same speaker with nothing VISIBLE between them are
  // one thing being said, not two: only the first keeps its avatar/name/model/
  // time. A collapsed stack or shell run is not something between them.
  const continued = useMemo(
    () => continuedAssistantIds(transcriptItems, isHidden),
    [transcriptItems, isHidden],
  );

  // A continuation has no header, so it must have no hairline above it either:
  // the divider alone is enough to read two halves of one turn as two turns.
  const undivided = useMemo(
    () => undividedItemIndices(transcriptItems, continued, isHidden),
    [transcriptItems, continued, isHidden],
  );

  // The "Clear" control goes on the row that explains the CURRENT error, and
  // only while the chat is actually in that state — an old error row in a chat
  // that has long since moved on gets no button. Read off the status, not the
  // rows: the status is what the sidebar queues on, so it is what "clear" means.
  const status = useChats((s) => s.byId[chatId]?.status);
  const errored = status === "failed" || status === "error";
  const errorRowId = useMemo(() => (errored ? currentErrorRowId(roots) : undefined), [errored, roots]);
  const clearError = useCallback(() => actions.clearError(chatId), [chatId]);
  const readOnly = useReadOnly();

  // Stable across renders (deps only change when the transcript does) so the
  // memoized row components actually get to bail out.
  const renderRow = useCallback(
    (row: ChatMessage): ReactNode => {
      switch (row.kind) {
        case "user":
          return <UserRow key={row.id} chatId={chatId} row={row} />;
        case "assistant":
          // A usage limit is announced TWICE — as this message and as the
          // errored result that follows. The result becomes the pause card
          // (with the schedule + cancel), so the bare echo is dropped. Only a
          // message that is nothing BUT the sentence qualifies.
          if (isLimitNotice(row.text)) return null;
          return (
            <AssistantRow
              key={row.id}
              chatId={chatId}
              row={row}
              continued={continued.has(row.id)}
            />
          );
        case "tool_use": {
          // A Task spawn renders as its run's card, whether or not the subagent
          // has produced any rows yet — so a just-launched run is visible
          // immediately rather than appearing once its first row lands.
          const run = runsById.get(row.toolUseId);
          if (run) return <SubagentCard key={row.id} run={run} />;
          const result = resultsByUse.get(row.toolUseId);
          // Its own card rather than a presentation: a loaded tool is neither a
          // command nor a file, so it must not join a terminal or file run.
          if (isToolSearch(row) && parseToolSearchCall(row)) {
            return <ToolSearchCard key={row.id} use={row} result={result} />;
          }
          // A successful publish is a card that opens the pane; while running
          // or after a failure it falls through to the ordinary Dispatch card.
          const artifact = artifactRefOf(row, result);
          if (artifact && result) {
            return <ArtifactCard key={row.id} use={row} result={result} artifact={artifact} />;
          }
          const presentation = toolPresentation(row);
          if (presentation?.kind === "dispatch") {
            return (
              <DispatchToolCard
                key={row.id}
                use={row}
                result={result}
                task={findTaskStatus(taskStatus, row.toolUseId, result)}
              />
            );
          }
          return (
            <ToolCallCard
              key={row.id}
              use={row}
              result={result}
              task={findTaskStatus(taskStatus, row.toolUseId, result)}
            />
          );
        }
        case "tool_result":
          return null; // folded into its ToolCallCard
        case "permission":
          // Every interactive card — permission, question, plan, plugin
          // approval, secret, review, browser takeover — is dispatched from
          // PermissionCard, so a viewer's are disabled here once rather than
          // card by card: a `<fieldset disabled>` reaches every button and
          // input inside, including ones a card adds later. The prompt itself
          // stays readable; only answering it is withheld (the server refuses
          // `answer-*` from a viewer regardless — viewer-policy.ts).
          return readOnly ? (
            <fieldset key={row.id} disabled aria-disabled className="m-0 min-w-0 border-0 p-0">
              <PermissionCard row={row} />
              {row.decision === "pending" && <ReadOnlyHint className="mt-1 px-1" />}
            </fieldset>
          ) : (
            <PermissionCard
              key={row.id}
              row={row}
              onDecide={(decision, remember) =>
                actions.answerPermission(chatId, row.requestId, decision, { remember })
              }
            />
          );
        case "result":
          // A turn killed by a usage limit isn't a failure, it's a pause — and
          // the chat has already scheduled itself to continue.
          if (row.isError && isLimitNotice(row.result)) {
            return <LimitPausedCard key={row.id} row={row} reason={row.result!} />;
          }
          return (
            <ResultRowView
              key={row.id}
              row={row}
              onClear={row.id === errorRowId ? clearError : undefined}
            />
          );
        case "system":
          return <SystemRowView key={row.id} row={row} />;
        case "notice":
          return (
            <NoticeRowView
              key={row.id}
              row={row}
              onClear={row.id === errorRowId ? clearError : undefined}
            />
          );
        default:
          return null;
      }
    },
    [chatId, continued, resultsByUse, runsById, taskStatus, errorRowId, clearError, readOnly],
  );

  return (
    <>
      {transcriptItems.map((item, itemIndex) => {
        // The parent's `divide-y` is a border-BOTTOM on every row but the last, so
        // suppressing the rule above a continuation means dropping it here.
        const rowClass = cn("cm-row-cv", undivided.has(itemIndex) && "border-b-0");
        if (item.kind === "files") {
          const first = item.rows[0]!;
          return (
            <div key={`files:${first.id}`} className={rowClass}>
              <RowErrorBoundary rowId={first.id} resetKey={`${first.id}:${item.rows.length}`}>
                <FileRunGroup
                  entries={item.rows.map((use) => {
                    const result = resultsByUse.get(use.toolUseId);
                    return { use, result, task: findTaskStatus(taskStatus, use.toolUseId, result) };
                  })}
                />
              </RowErrorBoundary>
            </div>
          );
        }
        if (item.kind === "pr") {
          const first = item.rows[0]!;
          return (
            <div key={`pr:${first.id}`} className={rowClass}>
              <RowErrorBoundary rowId={first.id} resetKey={`${first.id}:${item.rows.length}`}>
                <PrRunGroup
                  entries={item.rows.map((use) => {
                    const result = resultsByUse.get(use.toolUseId);
                    return { use, result, task: findTaskStatus(taskStatus, use.toolUseId, result) };
                  })}
                />
              </RowErrorBoundary>
            </div>
          );
        }
        if (item.kind === "issue") {
          const first = item.rows[0]!;
          return (
            <div key={`issue:${first.id}`} className={rowClass}>
              <RowErrorBoundary rowId={first.id} resetKey={`${first.id}:${item.rows.length}`}>
                <IssueRunGroup
                  entries={item.rows.map((use) => {
                    const result = resultsByUse.get(use.toolUseId);
                    return { use, result, task: findTaskStatus(taskStatus, use.toolUseId, result) };
                  })}
                />
              </RowErrorBoundary>
            </div>
          );
        }
        if (item.kind === "thinking") {
          const first = item.rows[0]!;
          return (
            <div key={`thinking:${first.id}`} className={rowClass}>
              <RowErrorBoundary rowId={first.id} resetKey={`${first.id}:${item.rows.length}`}>
                <ThinkingGroup rows={item.rows} />
              </RowErrorBoundary>
            </div>
          );
        }
        if (item.kind === "shell") {
          const first = item.rows[0]!;
          return (
            <div key={`shell:${first.id}`} className={rowClass}>
              <RowErrorBoundary rowId={first.id} resetKey={`${first.id}:${item.rows.length}`}>
                <ShellRunGroup
                  active={itemIndex === transcriptItems.length - 1}
                  entries={item.rows.map((use) => {
                    const result = resultsByUse.get(use.toolUseId);
                    return {
                      use,
                      result,
                      task: findTaskStatus(taskStatus, use.toolUseId, result),
                    };
                  })}
                />
              </RowErrorBoundary>
            </div>
          );
        }
        const row = item.row;
        const node = renderRow(row);
        // Rows that render nothing (a tool_result folded into its card) must emit
        // NO element — the parent's `divide-y` would draw a hairline for an empty
        // wrapper, and there are more folded results than visible rows.
        if (!node) return null;
        // `cm-row-cv` (content-visibility) lets the browser skip layout + paint
        // for off-screen rows. A long transcript keeps hundreds of rows in the
        // DOM; without this, scroll cost grows with history rather than with
        // what's on screen. Native scroll/anchoring/find-in-page all still work.
        return (
          <div key={row.id} data-row-id={row.id} className={rowClass}>
            <RowErrorBoundary rowId={row.id}>{node}</RowErrorBoundary>
          </div>
        );
      })}
      {errored && !errorRowId && (
        <div className="cm-row-cv">
          <ErrorSettleRow onClear={clearError} />
        </div>
      )}
    </>
  );
});
