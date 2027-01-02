import { useState } from "react";
import type { Chat } from "@dispatch/shared";
import { StatusDot, statusMeta, toneText } from "../ui/StatusDot.js";
import { formatDuration } from "../metrics/duration.js";
import { TitleText } from "../ui/TitleText.js";
import { purposeIcon } from "../config/sections.js";
import { useChats, isUnstartedChat } from "../../stores/chats.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { cn } from "../../lib/cn.js";
import { relTimeShort } from "../../lib/format.js";
import { useCopyId } from "../../lib/useCopyId.js";
import { foldedChildrenLabel } from "../layout/reviewLabel.js";
import { DeleteChatDialog } from "../chat/DeleteChatDialog.js";
import { useChatRename } from "../chat/useChatRename.js";
import { ActiveRail } from "./ActiveRail.js";
import { MarkerStack } from "./MarkerStack.js";
import { RowMenu } from "./RowMenu.js";
import { RowTray } from "./RowTray.js";
import { useBranchProcesses } from "./useBranchProcesses.js";
import { useRowTray } from "./useRowTray.js";

/**
 * The subtext's separator. Dimmer than either figure it sits between, so the
 * eye reads three values rather than one punctuated string.
 */
function Dot() {
  return <span className="text-faint/50"> · </span>;
}

export function ChatRow({
  chat,
  active,
  needsInput,
  now,
  runtimeMs,
  childChats,
  childrenNeedInput,
  expanded,
  liveShown,
  onToggleChildren,
  onClick,
}: {
  chat: Chat;
  active: boolean;
  needsInput: boolean;
  /** Shared "current time" tick so every row ages in lockstep. */
  now: number;
  /** Agent time under this chat — its own, its subagents', its children's. */
  runtimeMs: number;
  /** Reviewer and spawned chats folded under this row. Usually empty. */
  childChats: Chat[];
  childrenNeedInput: boolean;
  expanded: boolean;
  /**
   * Some children are drawn even while `expanded` is false — the live ones
   * ({@link isLive}). The toggle then reveals the rest rather than the first.
   */
  liveShown: boolean;
  onToggleChildren: () => void;
  onClick: () => void;
}) {
  const prSettled = useChats((s) => s.prSettled[chat.id] ?? false);
  const meta = statusMeta(useDisplayStatus(chat.id, chat.projectId, chat.status), prSettled, isUnstartedChat(chat));

  const tray = useRowTray();
  const { press } = tray;
  // Per-row subscription: re-renders this row (and refreshes its age) the moment
  // its activity clock advances — the recency ordering itself lives in the selector.
  const activityAt = useChats(
    (s) => s.lastActivity[chat.id] ?? chat.updatedAt ?? chat.createdAt,
  );
  const age = relTimeShort(activityAt, now);
  const PurposeIcon = purposeIcon(chat.purpose?.kind);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const rename = useChatRename(chat);
  const copyId = useCopyId();

  const childCount = `${childChats.length} chat${childChats.length === 1 ? "" : "s"}`;

  const processes = useBranchProcesses(chat, childChats);
  // What is folded under here, for the two places that stand in for the expanded
  // rows: reviewers broken down by PR, spawned chats counted. The runtime tooltip
  // keeps the plain count — it is about where the time went, and a per-PR
  // breakdown there is noise.
  const foldedLabel = foldedChildrenLabel(childChats);

  return (
    // `overflow-hidden` is what lets the action tray start fully off the row and
    // slide in: clipped HERE it can never reach the scroll container, where an
    // element past the right edge turns `overflow-y: auto` into a horizontal
    // scrollbar across the whole list.
    <div className="group/row relative overflow-hidden">
      <button
        data-testid="chat-row"
        {...press.press}
        // The click that ends a hold belongs to the gesture. Without this,
        // holding a row to reach its delete button also navigates you into the
        // chat you were about to act on.
        onClick={(e) => {
          if (press.swallowsClick(e)) return;
          onClick();
        }}
        className={cn(
          // Square and full-bleed: the highlight is the ROW, so it runs edge to
          // edge and the list reads as a list rather than a stack of cards.
          "relative flex w-full items-center gap-2.5 py-1.5 pl-2.5 pr-8 text-left transition-colors",
          active ? "bg-accent-ghost/70" : "hover:bg-hover",
        )}
      >
        <ActiveRail active={active} />
        {/* A chat the app spawned for a job wears that job's icon instead of the
            status dot — in a sidebar of a dozen rows it's the only way to spot
            the one that's off editing your config. It's a bare glyph in the
            dot's slot, tinted with the SAME tone the dot would have used: the
            icon says what the chat is, its colour says how the chat is doing,
            so one marker carries both and the row keeps one colour language.
            An unknown purpose kind falls back to the dot. */}
        {PurposeIcon ? (
          <span
            title={chat.purpose?.label ?? chat.purpose?.kind}
            className={cn(
              "flex size-[15px] shrink-0 items-center justify-center [&_svg]:size-3.5",
              toneText(meta.tone),
              "transition-colors duration-300",
              meta.pulse && "animate-pulse",
            )}
          >
            <PurposeIcon />
          </span>
        ) : (
          <StatusDot tone={meta.tone} pulse={meta.pulse} hollow={meta.hollow} size={7} />
        )}
        <MarkerStack
          childChats={childChats}
          childrenNeedInput={childrenNeedInput}
          processes={processes}
        />
        <span className="min-w-0 flex-1">
          <span
            className={cn(
              "block truncate text-base",
              active ? "font-semibold text-primary" : "text-secondary",
            )}
          >
            {/* `**category**:` in a title takes the accent — the category is
                what the eye scans a long sidebar FOR. See ui/TitleText. */}
            <TitleText title={chat.title} />
          </span>
          {/* Three different measurements, so three different colours — one grey
              run of text made them read as a single caption nobody parsed.
              STATUS takes the tone its own dot already has, so the row keeps one
              colour language (idle stays faint; a failure is red in both places).
              AGE is neutral. RUNTIME is `accent-2`, which is this palette's
              "something the machine did on your behalf" — the same violet
              `ui/Chip`'s `agent` tone uses for a subagent. */}
          <span className="mt-px block truncate text-2xs">
            <span className={toneText(meta.tone)}>{meta.label}</span>
            <Dot />
            <span className="text-muted">{age}</span>
            {runtimeMs > 0 && (
              <>
                <Dot />
                <span
                  className="text-accent-2"
                  title={
                    childChats.length
                      ? `${formatDuration(runtimeMs)} of agent time — this chat, its ` +
                        `subagents, and ${childCount}`
                      : `${formatDuration(runtimeMs)} of agent time — this chat and its subagents`
                  }
                >
                  {formatDuration(runtimeMs)}
                </span>
              </>
            )}
          </span>
        </span>
      </button>

      {/* Rename edits the row IN PLACE — same interaction as the transcript
          header, overlaid on the row so the list doesn't reflow mid-edit. It's
          a sibling of the row button because an input nested inside a button is
          invalid and swallows its own clicks. */}
      {rename.editing && (
        <div className="absolute inset-x-1 inset-y-0 flex items-center pl-[26px] pr-1">
          <input
            {...rename.inputProps}
            aria-label="Rename chat"
            // Selectable again, against the column's blanket `select-none`.
            // Nothing resets `user-select` for form controls, so the input
            // INHERITS it — measured `none` here against `auto` for the same
            // control outside the aside — and this field is the far end of the
            // very flow the blanket exists for: hold the row, tap the pencil,
            // land in a title you now cannot select to replace. On iOS the
            // callout is also how Select All and Paste are reached at all.
            className="w-full select-text [-webkit-touch-callout:default] border border-accent-line bg-inset px-1.5 py-0.5 text-base font-semibold text-primary outline-none"
          />
        </div>
      )}

      {!rename.editing && (
        <RowTray
          tray={tray}
          active={active}
          needsInput={needsInput}
          processes={processes}
          childChats={childChats}
          foldedLabel={foldedLabel}
          expanded={expanded}
          liveShown={liveShown}
          onToggleChildren={onToggleChildren}
        >
          <RowMenu
            chat={chat}
            tray={tray}
            rename={rename}
            copyId={copyId}
            processes={processes}
            setConfirmDelete={setConfirmDelete}
          />
        </RowTray>
      )}

      <DeleteChatDialog
        chatId={chat.id}
        title={chat.title}
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
      />
    </div>
  );
}
