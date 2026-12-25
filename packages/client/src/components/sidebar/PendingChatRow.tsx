import { Loader2 } from "lucide-react";
import { ActiveRail } from "./ActiveRail.js";

/**
 * The row a New chat will land in, drawn the instant the create is sent.
 *
 * Highlighted as the selected row, because it IS what you just selected — the
 * real row replaces it in the same commit and keeps the highlight. No
 * `data-flip-id`: FLIP would track it as a row of its own and slide the real
 * chat in from wherever the placeholder had been measured. Left untracked, the
 * swap is one row becoming another in place.
 *
 * Same box model as `ChatRow` (`py-1.5`, a 15px marker slot, `gap-2.5`, two
 * text lines), so the rows beneath don't jump when it is swapped for the real
 * one.
 */
export function PendingChatRow() {
  return (
    <div
      data-testid="pending-chat-row"
      role="status"
      aria-label="Creating chat"
      className="relative flex w-full items-center gap-2.5 bg-accent-ghost/70 py-1.5 pl-2.5 pr-8"
    >
      <ActiveRail active />
      <span className="flex size-[15px] shrink-0 items-center justify-center text-accent [&_svg]:size-3 [&_svg]:animate-spin">
        <Loader2 />
      </span>
      {/* Two lines, mirroring ChatRow's title + `text-2xs` caption. A one-line
          placeholder is ~14px shorter, so every row below it jumped on the
          swap — the one jank this row exists to avoid. */}
      <span className="min-w-0 flex-1 animate-pulse">
        <span className="block truncate text-base font-semibold text-muted">New chat…</span>
        <span className="mt-px block truncate text-2xs text-faint">Starting</span>
      </span>
    </div>
  );
}
