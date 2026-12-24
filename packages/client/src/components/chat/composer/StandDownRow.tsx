import { ArrowUp } from "lucide-react";
import { RowButton } from "../../ui/RowButton.js";

/**
 * The stand-down row, in place of the text box — the control row below it stays
 * live and visible on purpose: deciding what to do about the question means
 * reading the model, the effort, the context left and whether a turn is still
 * running, and a bar that hid all of that would be pushing you toward an answer
 * with the evidence removed. `RowButton`, not `Button`: this is a whole row that
 * happens to be clickable, and `Button` is `h-6 justify-center
 * whitespace-nowrap` with padding of its own.
 */
export function StandDownRow({
  reclaimHint,
  onTap,
}: {
  /** How to get the box back, in this device's words. */
  reclaimHint: string;
  onTap: () => void;
}) {
  return (
    <RowButton
      onClick={onTap}
      aria-label={`Answer the question above, or ${reclaimHint} a message anyway`}
      className="flex w-full items-center gap-2 px-3 pb-1 pt-2.5 text-xs text-muted hover:text-secondary"
    >
      <span className="flex w-full items-center gap-2 rounded-md border border-dashed border-line bg-inset/60 px-2.5 py-1.5">
        <ArrowUp className="size-3.5 shrink-0" />
        <span className="flex-1 truncate">Answer the question above</span>
        <span className="shrink-0 text-2xs uppercase tracking-wide text-muted/70">
          {reclaimHint}
        </span>
      </span>
    </RowButton>
  );
}
