import { MessagesSquare, SquareTerminal } from "lucide-react";
import type { Chat } from "@dispatch/shared";
import { childChatTint, childChatTitle, processTint, processTitle } from "../layout/rowMarkers.js";
import { Tooltip } from "../ui/Tooltip.js";
import { cn } from "../../lib/cn.js";
import type { BranchProcesses } from "./useBranchProcesses.js";

/**
 * A row marker's count, for assistive tech only.
 *
 * The glyphs carry their meaning in COLOUR and their counts in a tooltip, and
 * neither reaches a screen reader: `Tooltip` portals its bubble to the body
 * with nothing associating it back, and the trigger is a roleless, unfocusable
 * span. So the readable form is stated directly, inside the trigger — where it
 * joins the row button's accessible name, which is where you'd want a count
 * read out. `ProjectAgentBadge` (ProjectSwitcher.tsx) solves the identical problem the same way
 * and for the same reason.
 *
 * `when` is what keeps that name usable: "No child chats. No processes." on
 * every quiet row is noise in front of the title on the one row that matters.
 * A marker with nothing to report says nothing.
 */
function MarkerLabel({ text, when }: { text: string; when: boolean }) {
  return when ? <span className="sr-only">{text}</span> : null;
}

/**
 * What this row is holding, stacked in its own gutter between the
 * status marker and the title.
 *
 * Always mounted, faint when there is nothing to report, because the
 * alternative is a title that starts at a different x on every other
 * row — and the eye reads a ragged left edge as disorder long before it
 * reads the missing glyph as "nothing here". Faint IS the empty state.
 *
 * 10px glyphs, no digits: see `rowMarkers`, which owns the colour
 * rules and puts the counts in the tooltips.
 *
 * The shared `Tooltip`, NOT a `title` attribute. A native tooltip is
 * the browser's to schedule — around a second of hover before it
 * appears, if it appears at all — and these glyphs are the ONLY place
 * the counts live now, so "hover and wait and maybe" is not a way to
 * read them. The portal also gets the bubble out from under the row's
 * `overflow-hidden`.
 *
 * The padding is the hover TARGET: a 10px glyph is not something you
 * can reliably put a pointer on, and it buys the gap between the two
 * at the same time — they still read as one two-storey marker rather
 * than two markers that happen to be near each other.
 */
export function MarkerStack({
  childChats,
  childrenNeedInput,
  processes: { procs, processCount },
}: {
  childChats: Chat[];
  childrenNeedInput: boolean;
  processes: BranchProcesses;
}) {
  return (
    <span className="-mx-1.5 flex shrink-0 flex-col items-center [&_svg]:size-2.5">
      <Tooltip
        side="right"
        label={childChatTitle(childChats, childrenNeedInput)}
        triggerClassName={cn(
          "px-1.5 py-0.5 transition-colors duration-300",
          childChatTint(childChats, childrenNeedInput),
        )}
      >
        <MessagesSquare aria-hidden />
        <MarkerLabel
          text={childChatTitle(childChats, childrenNeedInput)}
          when={childChats.length > 0}
        />
      </Tooltip>
      <Tooltip
        side="right"
        label={processTitle(procs)}
        triggerClassName={cn("px-1.5 py-0.5 transition-colors duration-300", processTint(procs))}
      >
        <SquareTerminal aria-hidden />
        <MarkerLabel text={processTitle(procs)} when={processCount > 0} />
      </Tooltip>
    </span>
  );
}
