import type { ReactNode } from "react";
import { MessagesSquare, Skull } from "lucide-react";
import type { Chat } from "@dispatch/shared";
import { IconButton } from "../ui/IconButton.js";
import { StatusDot } from "../ui/StatusDot.js";
import { cn } from "../../lib/cn.js";
import { foldTip } from "./childRow.js";
import type { BranchProcesses } from "./useBranchProcesses.js";
import type { RowTrayState } from "./useRowTray.js";

/**
 * right rail (sibling of the row button — never a nested button): what the
 * row is quietly telling you at rest, and the actions that slide over it.
 *
 * The actions are a full-height TRAY, not floating glyphs. They overhang
 * the title, and against a chat called
 * `**review**: #139 chore(config): commit the…` transparent glyphs sat
 * in the middle of the word they were covering. The
 * tray carries the row's own highlight one step further (`bg-active` over
 * `bg-hover`, `accent-ghost` at full strength over the selected row's
 * 70%), so it reads as part of this row rather than a card dropped on
 * top, and the left border is the only edge it needs: where the border
 * is, the title ends.
 *
 * It stays MOUNTED and merely translated, so its buttons keep their tab
 * stop — which is why the resting markers are pinned rather than in
 * flow, and why they stand down for EVERY way the tray can arrive:
 * pointer hover, keyboard focus landing in the rail, or a touch HOLD.
 *
 * The hold is the touch answer, and `data-tray` is what carries it —
 * an ATTRIBUTE variant rather than a conditional class, because `cn` is
 * plain clsx with no conflict resolution, so a bare `translate-x-0`
 * would sit beside `translate-x-full` as two same-specificity utilities
 * and win or lose on emit order. `group-data-…` compiles to a class +
 * attribute selector, which is how the hover and focus variants beside
 * it already outrank the resting transform. Same reason `ui/IconButton`
 * reads its selected look off `aria-current`.
 */
export function RowTray({
  tray: { trayHeld, railRef, trayAction },
  active,
  needsInput,
  processes: { killing, killTip, reapable, onKillProcesses },
  childChats,
  foldedLabel,
  expanded,
  liveShown,
  onToggleChildren,
  children,
}: {
  tray: RowTrayState;
  active: boolean;
  needsInput: boolean;
  processes: BranchProcesses;
  childChats: Chat[];
  foldedLabel: string;
  expanded: boolean;
  liveShown: boolean;
  onToggleChildren: () => void;
  /** The options menu, whose button is the tray's last. */
  children: ReactNode;
}) {
  return (
    <div
      ref={railRef}
      data-tray={trayHeld ? "open" : undefined}
      className="group/rail absolute inset-y-0 right-0"
      // Focus on a button of a tray that is still outside the row scrolls the
      // row sideways to it: `overflow-hidden` hides the scrollbar, it does not
      // stop the scrolling. A tray that slides all the way in undoes that by
      // itself. One that was tabbed out of sooner did not, and the title stayed
      // 37px out of place.
      //
      // Not `overflow-clip` on the row, which forbids the scroll: a tooltip is
      // placed by where its button is on focus, and a button still outside the
      // row put it 63px too far right.
      onBlur={(e) => {
        const row = e.currentTarget.parentElement;
        if (row && !e.currentTarget.contains(e.relatedTarget)) row.scrollLeft = 0;
      }}
    >
      {needsInput && (
        <span
          className={cn(
            // The scroll track shares this surface's background, so gutter
            // and scrollbar read as one undifferentiated band and the dot
            // looked like it was floating in it.
            "pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2.5",
            "group-hover/row:hidden group-focus-within/rail:hidden",
            "group-data-[tray=open]/rail:hidden",
          )}
        >
          {/* All that is left out here. The counts for child chats and
              processes moved to the stacked glyphs beside the title, where
              they are visible on EVERY row rather than only at rest — the
              gutter's markers vanish the moment the tray slides in, which
              is exactly when you are deciding whether to open the menu. */}
          <StatusDot tone="warn" pulse size={6} />
        </span>
      )}
      <div
        className={cn(
          "absolute inset-y-0 right-0 flex items-center gap-0.5 border-l border-line px-1.5",
          "translate-x-full transition-transform duration-150 ease-[var(--ease-out)]",
          "group-hover/row:translate-x-0 group-focus-within/rail:translate-x-0",
          "group-data-[tray=open]/rail:translate-x-0",
          // OPAQUE, in two layers. `--p-active` and `--p-accent-ghost` are
          // translucent OVERLAYS (0.07 and 0.12 alpha) — as a bare
          // background the tray was 93% see-through and the row's title
          // read straight through the icons. The sidebar's own `surface`
          // goes underneath as a solid floor and the highlight is painted
          // over it as a gradient layer, which keeps it the off-colour of
          // the row it covers while actually covering it.
          "bg-surface",
          active
            ? "bg-[image:linear-gradient(var(--p-accent-ghost),var(--p-accent-ghost))]"
            : "bg-[image:linear-gradient(var(--p-active),var(--p-active))]",
        )}
      >
        {/* Reap what this branch is still holding, without going through
            the menu — leftmost, because it is the item you WON'T mean to
            press and the disclosure beside it is the one you press most.
            Only mounted when the kill is safe (`canReapBranch`), so the
            tray never grows a hair trigger over a running turn.

            Danger-coloured at rest rather than only on hover: it appears
            and disappears with the branch's own state, so the one glance
            you get at it has to say what it does. `!` on all three
            utilities because `cn` is plain clsx with no conflict
            resolution and `IconButton`'s own `hover:` colours are emitted
            after these — same reason the menu's kill item below shouts. */}
        {reapable && (
          <IconButton
            size="sm"
            disabled={killing}
            tip={killTip}
            className="!text-danger hover:!bg-danger-ghost hover:!text-danger"
            onClick={trayAction(() => void onKillProcesses())}
          >
            <Skull />
          </IconButton>
        )}
        {childChats.length > 0 && (
          <IconButton
            size="sm"
            active={expanded}
            aria-expanded={expanded}
            tip={foldTip(foldedLabel, expanded, liveShown)}
            onClick={trayAction(onToggleChildren)}
          >
            <MessagesSquare />
          </IconButton>
        )}
        {children}
      </div>
    </div>
  );
}
