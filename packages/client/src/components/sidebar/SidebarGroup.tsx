import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { useSidebarGroups } from "../../stores/sidebarGroups.js";
import { Badge } from "../ui/Chip.js";
import { RowButton } from "../ui/RowButton.js";
import { ScrollArea } from "../ui/ScrollArea.js";
import { ActiveRail } from "./ActiveRail.js";

/**
 * One group of the sidebar: a header that is always there, and under it the
 * rows, when it is the open one. The headers do not scroll, so whichever group
 * is open the others are one press away.
 *
 * There is always one open, so the open header has nothing to do and says so
 * (`aria-disabled`). It stays focusable: a header that dropped out of the tab
 * order on the press that opened it would take the focus with it.
 *
 * Home's is the exception. Its group has a page, and `onOpen` shows that, so the
 * open header still does something while another page is on screen.
 */
export function SidebarGroup({
  id,
  label,
  open,
  count,
  needsInput = 0,
  current,
  actions,
  keepMounted,
  onOpen,
  children,
}: {
  id: string;
  label: string;
  open: boolean;
  /** Beside the label, open or closed. Nothing for a group with no tally. */
  count?: number;
  /** Chats in here waiting for an answer. Shown while closed; open, the rows say it. */
  needsInput?: number;
  /** What fills the main area is in this group. Marked on the header while closed. */
  current?: boolean;
  /** Controls for the open group, at the right of its header. */
  actions?: ReactNode;
  /** Hide the rows when closed instead of dropping them, for rows that hold state. */
  keepMounted?: boolean;
  /** Also run by a press on the header. Absent while it would change nothing. */
  onOpen?: () => void;
  children: ReactNode;
}) {
  const openGroup = useSidebarGroups((s) => s.openGroup);
  const inert = open && !onOpen;
  const body = `sidebar-group-${id}`;
  return (
    <>
      <div className="relative flex h-8 shrink-0 items-center border-b pointer-coarse:h-10 border-line-soft">
        <ActiveRail active={!open && !!current} />
        <h2 className="flex h-full min-w-0 flex-1">
          <RowButton
            aria-expanded={open}
            aria-controls={open || keepMounted ? body : undefined}
            aria-disabled={inert || undefined}
            onClick={() => {
              openGroup(id);
              onOpen?.();
            }}
            className={cn(
              "flex h-full w-full items-center gap-1.5 px-2.5 text-2xs font-semibold uppercase tracking-[0.09em]",
              open ? "text-secondary" : "text-faint",
              inert ? "cursor-default" : "hover:bg-hover hover:text-primary",
            )}
          >
            <ChevronRight
              className={cn("size-3 shrink-0 transition-transform motion-reduce:transition-none", open && "rotate-90")}
            />
            <span className="truncate">{label}</span>
            {count !== undefined && <span className="cm-mono !text-2xs font-normal text-faint">{count}</span>}
            {!open && needsInput > 0 && (
              <span className="ml-auto" title={`${needsInput} waiting for your answer`}>
                <Badge count={needsInput} tone="warn" />
                <span className="sr-only"> waiting for your answer</span>
              </span>
            )}
          </RowButton>
        </h2>
        {open && actions && <div className="shrink-0 pr-2.5">{actions}</div>}
      </div>
      {(open || keepMounted) && (
        // `flex-initial`: as tall as its rows, so the next header follows them
        // rather than being pushed to the bottom, and it scrolls once it is not
        // given that much.
        <ScrollArea id={body} className={cn("min-h-0 flex-initial py-1.5", !open && "hidden")}>
          {children}
        </ScrollArea>
      )}
    </>
  );
}
