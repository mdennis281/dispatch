import { MessagesSquare, MessageSquareDashed } from "lucide-react";
import { StatusDot, statusMeta, toneText } from "../ui/StatusDot.js";
import { formatDuration } from "../metrics/duration.js";
import { TitleText } from "../ui/TitleText.js";
import { useChats, isUnstartedChat } from "../../stores/chats.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { cn } from "../../lib/cn.js";
import { relTimeShort } from "../../lib/format.js";
import { foldedChildrenLabel } from "../layout/reviewLabel.js";
import { ActiveRail } from "./ActiveRail.js";
import { ChildDisclosure } from "./ChildDisclosure.js";
import { type ChildRowProps, foldTip } from "./childRow.js";
import { atDepth, ROW_INDENT } from "./nesting.js";

/**
 * A folded row for a chat another chat SPAWNED — title, status, age.
 *
 * Deliberately not `ReviewRow` with the PR bits blanked. That row spends its
 * first column on `#140` and its middle on what the review posted, and a spawned
 * chat has neither: it would show `PR` over an empty column for every row, which
 * is the layout claiming a fact it does not have. What identifies a spawned chat
 * is the title its brief was given, so the title is what gets the width.
 *
 * Everything else is `ReviewRow`'s, on purpose — the same indent so both kinds
 * line up against the one thread rail, the same full-bleed highlight, the same
 * status tone and pulse, the same age-or-attention-dot at the right edge. A
 * branch holding one of each should read as one list, not two.
 *
 * The one thing deliberately NOT shared is the glyph. It keeps the speech
 * bubbles the parent row's child-chat marker already uses, so "a chat somebody
 * spawned" is one picture wherever it appears, and the reviewer beside it wears
 * a pull request instead — with a reviewer of THIS row now indented beneath it,
 * the two are adjacent far more often than they used to be.
 */
export function SpawnRow({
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
  const activityAt = useChats(
    (s) => s.lastActivity[chat.id] ?? chat.updatedAt ?? chat.createdAt,
  );
  const meta = statusMeta(useDisplayStatus(chat.id, chat.status), false, isUnstartedChat(chat));
  const folded = foldedChildrenLabel(childChats);

  return (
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
        data-testid="spawn-row"
        onClick={onClick}
        title={chat.title}
        className={cn(
          // Indented by PADDING, not by a margin — the highlight still runs the
          // full width of the sidebar, exactly like the row it hangs off.
          "relative flex w-full items-center gap-2 py-1 pr-2.5 text-left transition-colors",
          atDepth(ROW_INDENT, depth),
          active ? "bg-accent-ghost/70" : "hover:bg-hover",
        )}
      >
        <ActiveRail active={active} />
        <span
          className={cn(
            "flex size-3.5 shrink-0 items-center justify-center [&_svg]:size-3",
            toneText(meta.tone),
            "transition-colors duration-300",
            meta.pulse && "animate-pulse",
          )}
        >
          {/* A child row has no dot to hollow out — it spends the marker slot on
              the glyph that says what KIND of row this is — so "never run" lands
              here as the DASHED bubble: the same "outlined, not filled in" read
              the top-level row gets from `hollow`, in the only vocabulary this
              row has. Without it a branch dragged into "New" by one unstarted
              child drew ten identical rows and never said which one. */}
          {meta.hollow ? <MessageSquareDashed /> : <MessagesSquare />}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-2xs",
            active ? "text-primary" : "text-secondary",
          )}
        >
          <TitleText title={chat.title} />
        </span>
        {/* The status word, which the reviewer row spends on its verdict instead.
            Dimmer than the title: on a row whose point is WHICH chat this is, the
            title has to win, and five children all saying "Idle" in full strength
            is a column of noise beside five titles that differ. */}
        <span className={cn("shrink-0 text-2xs", toneText(meta.tone), "opacity-80")}>
          {meta.label}
        </span>
        {runtimeMs > 0 && (
          <span
            className="shrink-0 text-2xs text-accent-2"
            title={`${formatDuration(runtimeMs)} of agent time`}
          >
            {formatDuration(runtimeMs)}
          </span>
        )}
        {/* A question anywhere under here surfaces on THIS row too: a collapsed
            reviewer's attention dot is behind a click, and the whole point of
            the dot is that it is not. */}
        {needsInput || childrenNeedInput ? (
          <StatusDot tone="warn" pulse size={5} />
        ) : (
          <span className="shrink-0 text-2xs text-muted">{relTimeShort(activityAt, now)}</span>
        )}
      </button>
    </div>
  );
}
