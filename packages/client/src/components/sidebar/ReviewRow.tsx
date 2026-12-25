import { GitPullRequestArrow } from "lucide-react";
import { parsePrRecordKey, reviewTargetKey, type Chat, type PrRosterRow } from "@dispatch/shared";
import { StatusDot, statusMeta, toneText } from "../ui/StatusDot.js";
import { formatDuration } from "../metrics/duration.js";
import { useChats, isUnstartedChat } from "../../stores/chats.js";
import { usePrs } from "../../stores/prs.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { cn } from "../../lib/cn.js";
import { relTimeShort } from "../../lib/format.js";
import { foldedChildrenLabel } from "../layout/reviewLabel.js";
import { ActiveRail } from "./ActiveRail.js";
import { ChildDisclosure } from "./ChildDisclosure.js";
import { type ChildRowProps, foldTip } from "./childRow.js";
import { atDepth, ROW_INDENT } from "./nesting.js";

/**
 * One reviewer chat, under the chat whose PR it read.
 *
 * Deliberately NOT a `ChatRow`. The parent directly above already carries the
 * change's title, and `review: #139 chore(config): commit the…` repeated under
 * it is the same sentence twice at half the width. What the parent can't say is
 * which PR this round read, what came back of it, and what it cost — so that is
 * the whole row, on one line, in the same four colours the parent's subtext uses.
 */
export function ReviewRow({
  chat,
  depth,
  active,
  needsInput,
  now,
  runtimeMs,
  childChats,
  childrenNeedInput,
  expanded,
  liveShown,
  onToggleChildren,
  onClick,
}: ChildRowProps) {
  const key = reviewTargetKey(chat);
  const record = usePrs((s) => (key ? s.byKey[key] : undefined));
  const activityAt = useChats(
    (s) => s.lastActivity[chat.id] ?? chat.updatedAt ?? chat.createdAt,
  );
  // `unstarted` here too, though a reviewer is spawned mid-turn and almost never
  // sits unstarted: when one does, this row's text column is the only place that
  // can say so — the PR glyph has no dashed twin to swap in.
  const meta = statusMeta(useDisplayStatus(chat.id, chat.status), false, isUnstartedChat(chat));
  const number = record?.number ?? (key ? parsePrRecordKey(key)?.number : undefined);
  const round = reviewRound(chat, record);
  const posted = reviewSummary(round);
  const folded = foldedChildrenLabel(childChats);

  return (
    // The wrapper exists for the disclosure, which cannot live inside the row
    // button. It is `contents` when there is nothing to fold, so a leaf row is
    // byte-for-byte the box it always was.
    <div className={childChats.length > 0 ? "relative" : "contents"}>
      {childChats.length > 0 && (
        <ChildDisclosure
          depth={depth}
          open={expanded}
          liveShown={liveShown}
          label={foldTip(folded, expanded, liveShown)}
          onToggle={onToggleChildren}
        />
      )}
      <button
        data-testid="review-row"
        onClick={onClick}
        title={record?.title ?? chat.purpose?.label}
        className={cn(
          // Indented by PADDING, not by a margin — the highlight still runs the
          // full width of the sidebar, exactly like the row it hangs off.
          "relative flex w-full items-center gap-2 py-1 pr-2.5 text-left transition-colors",
          atDepth(ROW_INDENT, depth),
          active ? "bg-accent-ghost/70" : "hover:bg-hover",
        )}
      >
        <ActiveRail active={active} />
        {/* A pull request, not speech bubbles. The catalog gives `pr:review` the
            bubbles it posts, and that was right while a reviewer was the ONLY
            thing folded under a chat — now a spawned chat sits beside it wearing
            the same glyph, and two kinds of row that differ only in their text
            columns is the confusion this nesting exists to end. This is the
            picture the Attention Queue already draws for a review. */}
        <span
          className={cn(
            "flex size-3.5 shrink-0 items-center justify-center [&_svg]:size-3",
            toneText(meta.tone),
            "transition-colors duration-300",
            meta.pulse && "animate-pulse",
          )}
        >
          <GitPullRequestArrow />
        </span>
        <span
          className={cn("cm-mono shrink-0 !text-2xs", active ? "text-primary" : "text-secondary")}
        >
          {number != null ? `#${number}` : "PR"}
        </span>
        {/* What came back, or — when the registry can't say — what the reviewer
            is doing. Findings take `warn` when the review asked for changes,
            because "3 comments" and "3 comments that block the merge" are not
            the same news and the row is the only place that distinction is cheap
            to make. */}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-2xs",
            posted
              ? round?.postedEvent === "REQUEST_CHANGES"
                ? "text-warn"
                : "text-info"
              : toneText(meta.tone),
          )}
        >
          {posted ?? meta.label}
        </span>
        {runtimeMs > 0 && (
          <span
            className="shrink-0 text-2xs text-accent-2"
            title={`${formatDuration(runtimeMs)} reviewing`}
          >
            {formatDuration(runtimeMs)}
          </span>
        )}
        {needsInput || childrenNeedInput ? (
          <StatusDot tone="warn" pulse size={5} />
        ) : (
          <span className="shrink-0 text-2xs text-muted">{relTimeShort(activityAt, now)}</span>
        )}
      </button>
    </div>
  );
}

/**
 * What this reviewer left on the pull request, when the registry still knows.
 *
 * The current round lives on `reviewAgent` itself; earlier ones in its
 * `pastRounds` archive, each keyed by the chat that posted it. Matching by chat
 * id is the point — labelling an old reviewer with the newest round's count
 * would be a confident claim about work it never did. A round found in neither
 * (it never posted, or predates the archive) falls back to its own status.
 */
function reviewRound(
  chat: Chat,
  record: PrRosterRow | undefined,
): { findings?: number; postedEvent?: "COMMENT" | "REQUEST_CHANGES" | "APPROVE" } | null {
  const agent = record?.reviewAgent;
  if (!agent) return null;
  if (agent.chatId === chat.id && agent.postedAt) return agent;
  return agent.pastRounds?.find((r) => r.chatId === chat.id) ?? null;
}

function reviewSummary(round: ReturnType<typeof reviewRound>): string | null {
  if (!round) return null;
  const n = round.findings ?? 0;
  return n ? `${n} comment${n === 1 ? "" : "s"}` : "no comments";
}
