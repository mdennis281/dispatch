import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";
import { CELL_ATTR, ITEMS_ATTR } from "./transcriptMotion.js";

/** Every cell is this tall. The even spacing is what says "not messages yet". */
const CELL_PX = 72;
/** Cells above an open transcript that has older messages. */
const OLDER_CELLS = 4;
/** Enough for the tallest pane; the surplus runs off the top, unscrollable. */
const FILL_CELLS = 24;

/** How much room the `older` form takes, so paging can start before it shows. */
export const OLDER_SKELETON_PX = CELL_PX * OLDER_CELLS;

/** Bar widths per cell; uneven so they read as text, not a table. */
const BARS = [
  ["w-3/5", "w-2/5"],
  ["w-11/12", "w-1/2"],
  ["w-2/3", "w-1/3"],
  ["w-5/6", "w-3/5"],
];

/**
 * A ruled, evenly spaced grid standing in for messages that aren't here.
 *
 * Its lines are the transcript's own dividers, pulled to equal distances (see
 * transcriptMotion.ts), and when messages land they slide back out to the real
 * edges. `children` is the bottom cell, right at the seam where messages are
 * missing: what is loading, or the button that loads it.
 *
 * `fill` takes the column's spare height, so messages that beat the page here
 * already sit where they will be once the rest is in. `older` is a fixed height
 * whether or not it is `active`: growing when a load starts would shove the
 * reader, and iOS has no scroll anchoring to absorb it.
 */
export function TranscriptSkeleton({
  size,
  active,
  children,
}: {
  size: "fill" | "older";
  active: boolean;
  children: ReactNode;
}) {
  const cells = size === "fill" ? FILL_CELLS : OLDER_CELLS;
  return (
    <div
      {...{ [ITEMS_ATTR]: "" }}
      role={active ? "status" : undefined}
      className={cn("flex flex-col justify-end", size === "fill" && "flex-1 basis-0")}
      style={{ minHeight: OLDER_SKELETON_PX }}
    >
      {Array.from({ length: cells }, (_, i) => {
        const label = i === cells - 1;
        return (
          <div
            key={i}
            {...{ [CELL_ATTR]: "" }}
            className="cm-motion-cell flex shrink-0 flex-col justify-center border-b px-4"
            style={{ height: CELL_PX }}
          >
            {label ? (
              <div className="flex items-center justify-center gap-2 text-xs text-muted">
                {children}
              </div>
            ) : (
              <div aria-hidden className={cn("transition-opacity", !active && "opacity-0")}>
                <div
                  className="cm-skeleton flex items-center gap-3"
                  // Up from the seam: the direction the missing messages lie in.
                  style={{ animationDelay: `${(cells - i) * 110}ms` }}
                >
                  <span className="size-6 shrink-0 rounded-md bg-primary/12" />
                  <span className="flex min-w-0 flex-1 flex-col gap-2">
                    {BARS[i % BARS.length]!.map((width) => (
                      <span key={width} className={cn("h-2 rounded-full bg-primary/12", width)} />
                    ))}
                  </span>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
