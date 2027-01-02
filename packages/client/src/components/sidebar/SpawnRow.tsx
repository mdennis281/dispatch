import { MessagesSquare, MessageSquareDashed } from "lucide-react";
import { statusMeta, toneText } from "../ui/StatusDot.js";
import { TitleText } from "../ui/TitleText.js";
import { isUnstartedChat } from "../../stores/chats.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { cn } from "../../lib/cn.js";
import type { ChildRowProps } from "./childRow.js";
import { ChildRowShell } from "./ChildRowShell.js";

/**
 * A folded row for a chat another chat SPAWNED — title, status, age.
 *
 * Deliberately not `ReviewRow` with the PR bits blanked. That row spends its
 * first column on `#140` and its middle on what the review posted, and a spawned
 * chat has neither: it would show `PR` over an empty column for every row, which
 * is the layout claiming a fact it does not have. What identifies a spawned chat
 * is the title its brief was given, so the title is what gets the width.
 *
 * Everything else is `ReviewRow`'s, on purpose, and lives in `ChildRowShell`.
 *
 * The one thing deliberately NOT shared is the glyph. It keeps the speech
 * bubbles the parent row's child-chat marker already uses, so "a chat somebody
 * spawned" is one picture wherever it appears, and the reviewer beside it wears
 * a pull request instead — with a reviewer of THIS row now indented beneath it,
 * the two are adjacent far more often than they used to be.
 */
export function SpawnRow(row: ChildRowProps) {
  const { chat, active } = row;
  const meta = statusMeta(useDisplayStatus(chat.id, chat.projectId, chat.status), false, isUnstartedChat(chat));

  return (
    <ChildRowShell
      row={row}
      meta={meta}
      testId="spawn-row"
      title={chat.title}
      // A child row has no dot to hollow out — it spends the marker slot on the
      // glyph that says what KIND of row this is — so "never run" lands here as
      // the DASHED bubble: the same "outlined, not filled in" read the top-level
      // row gets from `hollow`, in the only vocabulary this row has. Without it a
      // branch dragged into "New" by one unstarted child drew ten identical rows
      // and never said which one.
      icon={meta.hollow ? <MessageSquareDashed /> : <MessagesSquare />}
      runtimeNoun="of agent time"
    >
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
    </ChildRowShell>
  );
}
