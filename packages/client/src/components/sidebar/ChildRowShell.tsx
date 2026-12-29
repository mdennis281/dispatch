import type { ReactNode } from "react";
import { StatusDot, toneText, type statusMeta } from "../ui/StatusDot.js";
import { formatDuration } from "../metrics/duration.js";
import { useChats } from "../../stores/chats.js";
import { cn } from "../../lib/cn.js";
import { relTimeShort } from "../../lib/format.js";
import { foldedChildrenLabel } from "../layout/reviewLabel.js";
import { ActiveRail } from "./ActiveRail.js";
import { ChildDisclosure } from "./ChildDisclosure.js";
import { type ChildRowProps, foldTip } from "./childRow.js";
import { atDepth, ROW_INDENT } from "./nesting.js";

/**
 * The box every folded row is drawn in: `ReviewRow` and `SpawnRow` fill in the
 * glyph and the middle.
 *
 * A branch holding one of each should read as one list, not two, so what they
 * share is decided here once: the indent that lines both up against the one
 * thread rail, the full-bleed highlight, the status tone and pulse, the runtime,
 * and the age-or-attention-dot at the right edge.
 */
export function ChildRowShell({
  row,
  meta,
  testId,
  title,
  icon,
  runtimeNoun,
  children,
}: {
  row: ChildRowProps;
  meta: ReturnType<typeof statusMeta>;
  testId: string;
  title: string | undefined;
  icon: ReactNode;
  /** What the runtime was spent on, for its tooltip: "4m reviewing". */
  runtimeNoun: string;
  children: ReactNode;
}) {
  const { chat, depth, active, runtimeMs, childChats, expanded, liveShown } = row;
  const activityAt = useChats(
    (s) => s.lastActivity[chat.id] ?? chat.updatedAt ?? chat.createdAt,
  );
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
          onToggle={row.onToggleChildren}
        />
      )}
      <button
        data-testid={testId}
        onClick={row.onClick}
        title={title}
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
          {icon}
        </span>
        {children}
        {runtimeMs > 0 && (
          <span
            className="shrink-0 text-2xs text-accent-2"
            title={`${formatDuration(runtimeMs)} ${runtimeNoun}`}
          >
            {formatDuration(runtimeMs)}
          </span>
        )}
        {/* A question anywhere under here surfaces on THIS row too: a collapsed
            reviewer's attention dot is behind a click, and the whole point of
            the dot is that it is not. */}
        {row.needsInput || row.childrenNeedInput ? (
          <StatusDot tone="warn" pulse size={5} />
        ) : (
          <span className="shrink-0 text-2xs text-muted">{relTimeShort(activityAt, row.now)}</span>
        )}
      </button>
    </div>
  );
}
