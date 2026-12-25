import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/cn.js";
import { atDepth, DISCLOSURE_INSET } from "./nesting.js";

/**
 * The fold control for a child row that has children of its own.
 *
 * A SIBLING of the row button, positioned over the thread rail rather than
 * inside the row's flex — a button nested inside a button is invalid and
 * swallows its own clicks, which is the same reason the parent row's action tray
 * and rename input are siblings too.
 *
 * It sits in the row's left padding, so it costs the title no width, and it is
 * always visible rather than hover-gated: it is the ONLY thing saying this row
 * has anything under it, and on touch there is no hover to reveal it with. The
 * hit area is the full row height by 20px for the same reason.
 */
export function ChildDisclosure({
  depth,
  open,
  liveShown,
  label,
  onToggle,
}: {
  depth: number;
  open: boolean;
  /** Live rows are showing under a closed fold — the chevron sits half-way. */
  liveShown: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={onToggle}
      className={cn(
        "absolute inset-y-0 z-10 flex w-5 items-center justify-center",
        // `muted`, not `faint`. Faint is this sidebar's "nothing to report" tone
        // (see the resting row markers), and a chevron only exists on a row that
        // HAS something to report — it is the one affordance saying so.
        "text-muted transition-colors hover:text-primary [&_svg]:size-2.5",
        atDepth(DISCLOSURE_INSET, depth - 1),
      )}
    >
      {/* Half-turned when live rows show under a closed fold: rows below a
          closed chevron read as someone else's, and an open one promises
          there is nothing more to see. */}
      <ChevronRight
        aria-hidden
        className={cn(
          "transition-transform duration-150",
          open ? "rotate-90" : liveShown && "rotate-45",
        )}
      />
    </button>
  );
}
