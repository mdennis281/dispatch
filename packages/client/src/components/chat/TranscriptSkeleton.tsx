import { Spinner } from "../ui/Spinner.js";
import { cn } from "../../lib/cn.js";

/** Line widths per stand-in message; uneven so they read as text, not a table. */
const MESSAGES = [
  ["w-3/5", "w-2/5"],
  ["w-11/12", "w-4/5", "w-1/2"],
  ["w-2/3"],
  ["w-5/6", "w-3/4", "w-1/3"],
  ["w-1/2", "w-2/5"],
  ["w-10/12", "w-7/12"],
];

/**
 * Stand-ins for messages that haven't arrived.
 *
 * Fills whatever the column has spare, so messages that DID arrive (live rows
 * land without waiting for the history page) already sit at the bottom, where
 * they'll be once the rest comes in above them. The label is at the bottom for
 * the same reason: it marks the exact seam where messages are missing.
 */
export function TranscriptSkeleton({ partial }: { partial: boolean }) {
  return (
    <div
      role="status"
      className="flex min-h-44 flex-1 basis-0 flex-col justify-end overflow-hidden"
    >
      <div aria-hidden className="cm-skeleton flex flex-col">
        {MESSAGES.map((lines, i) => (
          <div key={i} className="flex gap-3 px-4 py-4">
            <span className="size-6 shrink-0 rounded-md bg-hover" />
            <span className="flex min-w-0 flex-1 flex-col gap-2 pt-1.5">
              {lines.map((width, j) => (
                <span key={j} className={cn("h-2.5 rounded-full bg-hover", width)} />
              ))}
            </span>
          </div>
        ))}
      </div>
      <p className="flex items-center justify-center gap-2 py-3 text-xs text-muted">
        <Spinner size={11} />
        {partial ? "Loading the rest of the messages…" : "Loading messages…"}
      </p>
    </div>
  );
}
