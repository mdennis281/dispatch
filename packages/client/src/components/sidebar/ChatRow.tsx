import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Trash2,
  Pencil,
  MessagesSquare,
  SquareTerminal,
  Menu,
  RefreshCw,
  Activity,
  Skull,
  Copy,
} from "lucide-react";
import type { Chat } from "@dispatch/shared";
import { Popover, MenuItem } from "../ui/Popover.js";
import { IconButton } from "../ui/IconButton.js";
import { StatusDot, statusMeta, toneText } from "../ui/StatusDot.js";
import { formatDuration } from "../metrics/duration.js";
import { TitleText } from "../ui/TitleText.js";
import { purposeIcon } from "../config/sections.js";
import {
  canReapBranch,
  childChatTint,
  childChatTitle,
  processTint,
  processTitle,
} from "../layout/rowMarkers.js";
import { Tooltip } from "../ui/Tooltip.js";
import { useChats, isChatWorking, isUnstartedChat } from "../../stores/chats.js";
import { useChatProcesses, branchProcessCount, branchChatIds } from "../../stores/chatProcesses.js";
import { openOverlay } from "../../stores/view.js";
import { useDisplayStatus } from "../../stores/scheduler.js";
import { actions } from "../../lib/actions.js";
import { cn } from "../../lib/cn.js";
import { relTimeShort } from "../../lib/format.js";
import { useLongPress } from "../../lib/useLongPress.js";
import { useCopyId } from "../../lib/useCopyId.js";
import { foldedChildrenLabel } from "../layout/reviewLabel.js";
import { DeleteChatDialog } from "../chat/DeleteChatDialog.js";
import { PauseChatMenuItem } from "../chat/PauseChatMenuItem.js";
import { useChatRename } from "../chat/useChatRename.js";
import { ReadOnlyDisabled } from "../ui/ReadOnly.js";
import { ActiveRail } from "./ActiveRail.js";
import { foldTip } from "./childRow.js";

/**
 * The subtext's separator. Dimmer than either figure it sits between, so the
 * eye reads three values rather than one punctuated string.
 */
function Dot() {
  return <span className="text-faint/50"> · </span>;
}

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
  const meta = statusMeta(useDisplayStatus(chat.id, chat.status), prSettled, isUnstartedChat(chat));

  // The action tray, when it was asked for by a HOLD rather than by hovering.
  //
  // A touch device has no hover, and the tray used to answer that by being
  // permanently out on a coarse pointer — a 32px gutter overhanging every title
  // in the list, on the screen with the least width to spare, and covering the
  // one part of the row you read. So on touch it now arrives the way a phone
  // asks for a row's actions anywhere else: press and hold.
  const [trayHeld, setTrayHeld] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const press = useLongPress(useCallback(() => setTrayHeld(true), []));

  // An action taken is the tray's job done, so it goes away with the press that
  // used it. The menu itself is portalled, but clearing the held state still
  // matters on touch: closing it must not bring the hover rail back over the
  // title it just renamed.
  const trayAction = (run: () => void) => () => {
    setTrayHeld(false);
    run();
  };

  // Any press OUTSIDE the tray puts it away — including elsewhere on this row,
  // and including a press on another row, which is what keeps one tray out at a
  // time without the rows having to know about each other.
  //
  // Outside the TRAY, not outside the row: the tray's own buttons are 24px and
  // they SLIDE, so dismissing on a press that lands on one would move it out
  // from under the finger before the click resolves — and a `click` whose down
  // and up have different targets is dispatched to their common ancestor, i.e.
  // never to the button that was pressed.
  useEffect(() => {
    if (!trayHeld) return;
    const onPress = (e: PointerEvent) => {
      if (e.target instanceof Node && railRef.current?.contains(e.target)) return;
      setTrayHeld(false);
    };
    window.addEventListener("pointerdown", onPress, true);
    return () => window.removeEventListener("pointerdown", onPress, true);
  }, [trayHeld]);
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

  // OS processes this branch is holding — the session subprocess, every MCP
  // server under it, and any background shell it started, summed across the
  // chats folded into the row. Per-row subscription like `activityAt`
  // above: one poll updates every row, and only the rows whose number moved
  // re-render.
  // `useMemo` over the STORE'S OWN reference, never a selector that computes.
  // `branchProcessCount` returns a fresh `{session, shells}` every call, and a
  // zustand selector is compared with `Object.is` — so as a selector this hands
  // `useSyncExternalStore` a new snapshot on every check, never converges, and
  // takes the whole app down with `Minified React error #185`. Not theoretical:
  // it did, the first time this returned an object instead of a number. Same
  // trap `useProjectChatTree` documents, and `stores/prs.ts` explains at length.
  const procByChat = useChatProcesses((s) => s.byChat);
  const procs = useMemo(
    () => branchProcessCount(procByChat, chat.id, childChats),
    [procByChat, chat.id, childChats],
  );
  const processCount = procs.session + procs.shells;
  const killProcesses = useChatProcesses((s) => s.kill);
  const [killing, setKilling] = useState(false);
  // Is anything on this branch mid-turn? `isChatWorking`, not
  // `status === "running"`: `waiting` is a tool blocked on work elsewhere, and
  // a `watch_pr` parked on a PR for ten minutes is the longest stretch a kill
  // could interrupt. Both the tip below and the tray's reap button read this
  // one definition — two spellings of "busy" a line apart is a bug waiting.
  const branchWorking =
    isChatWorking(chat.status) || childChats.some((c) => isChatWorking(c.status));
  // A LABEL, not an explanation. These sit on hover over a 24px button in a
  // narrow column, and a sentence there is a paragraph floating over the
  // sidebar — the rationale belongs in Settings → Context, which is where the
  // policy is actually set. The one thing worth interrupting for is that a turn
  // is mid-flight, because that is the only part which is not recoverable.
  //
  // "in flight", not "running": `branchWorking` counts `waiting` and `queued`
  // too, and a tip that names the STATUS would be wrong for the case it exists
  // for — the ten-minute `watch_pr` reads `waiting`, and someone who checked
  // the row and saw no "Running" would take the warning as stale. Only the
  // menu ever shows this half now; the tray's button is gated on the branch
  // being at rest, so its tip is always the short one.
  const killTip = branchWorking
    ? `End ${processCount} processes — interrupts a turn in flight`
    : `End ${processCount} processes`;

  // The tray's one-click reap, offered only for a branch holding processes with
  // nothing left running them. See `canReapBranch` for why the busy case is
  // deliberately menu-only.
  const reapable = canReapBranch(procs, chat.status, childChats);

  const onKillProcesses = async (): Promise<void> => {
    if (killing) return;
    setKilling(true);
    try {
      await killProcesses(branchChatIds(chat.id, childChats));
    } finally {
      setKilling(false);
    }
  };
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
        {/* What this row is holding, stacked in its own gutter between the
            status marker and the title.

            Always mounted, faint when there is nothing to report, because the
            alternative is a title that starts at a different x on every other
            row — and the eye reads a ragged left edge as disorder long before it
            reads the missing glyph as "nothing here". Faint IS the empty state.

            10px glyphs, no digits: see `rowMarkers`, which owns the colour
            rules and puts the counts in the tooltips.

            The shared `Tooltip`, NOT a `title` attribute. A native tooltip is
            the browser's to schedule — around a second of hover before it
            appears, if it appears at all — and these glyphs are the ONLY place
            the counts live now, so "hover and wait and maybe" is not a way to
            read them. The portal also gets the bubble out from under the row's
            `overflow-hidden`.

            The padding is the hover TARGET: a 10px glyph is not something you
            can reliably put a pointer on, and it buys the gap between the two
            at the same time — they still read as one two-storey marker rather
            than two markers that happen to be near each other. */}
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

      {/* right rail (sibling of the row button — never a nested button): what the
          row is quietly telling you at rest, and the actions that slide over it.

          The actions are a full-height TRAY, not floating glyphs. They overhang
          the title, and against a chat called
          `**review**: #139 chore(config): commit the…` transparent glyphs sat
          in the middle of the word they were covering. The
          tray carries the row's own highlight one step further (`bg-active` over
          `bg-hover`, `accent-ghost` at full strength over the selected row's
          70%), so it reads as part of this row rather than a card dropped on
          top, and the left border is the only edge it needs: where the border
          is, the title ends.

          It stays MOUNTED and merely translated, so its buttons keep their tab
          stop — which is why the resting markers are pinned rather than in
          flow, and why they stand down for EVERY way the tray can arrive:
          pointer hover, keyboard focus landing in the rail, or a touch HOLD.

          The hold is the touch answer, and `data-tray` is what carries it —
          an ATTRIBUTE variant rather than a conditional class, because `cn` is
          plain clsx with no conflict resolution, so a bare `translate-x-0`
          would sit beside `translate-x-full` as two same-specificity utilities
          and win or lose on emit order. `group-data-…` compiles to a class +
          attribute selector, which is how the hover and focus variants beside
          it already outrank the resting transform. Same reason `ui/IconButton`
          reads its selected look off `aria-current`. */}
      {!rename.editing && (
        <div
          ref={railRef}
          data-tray={trayHeld ? "open" : undefined}
          className="group/rail absolute inset-y-0 right-0"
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
            <Popover
              side="right"
              align="end"
              className="min-w-[232px] p-1"
              trigger={({ open, toggle }) => (
                <IconButton size="sm" tip="Chat options" active={open} onClick={toggle}>
                  <Menu />
                </IconButton>
              )}
            >
              {(_close, closeAfter) => {
                const choose = (run: () => void) => {
                  // Some choices (notably Rename) unmount this rail. Defer
                  // them through Popover's shared close lifecycle so the full
                  // retract finishes before the action can remove its trigger.
                  closeAfter(() => {
                    setTrayHeld(false);
                    run();
                  });
                };

                return (
                  <div className="flex flex-col">
                    {/* Same split as the transcript header's menu: a viewer
                        keeps the reads, the writes are disabled. */}
                    <ReadOnlyDisabled>
                    <MenuItem icon={<Pencil />} onClick={() => choose(rename.start)}>
                      Rename
                    </MenuItem>
                    <MenuItem
                      icon={<RefreshCw />}
                      onClick={() => choose(() => actions.regenerateTitle(chat.id))}
                    >
                      Regenerate title
                    </MenuItem>
                    </ReadOnlyDisabled>
                    {/* The CHAT id — what `chat_read`/`chat_find` and every chat
                        route are keyed by. Same item, same wording and same
                        toast as the transcript header's menu: the sidebar is
                        where you are when you want to hand another agent the id
                        of a chat you are NOT currently in, which is most of the
                        times anyone wants one. */}
                    <MenuItem
                      icon={<Copy />}
                      onClick={() => choose(() => copyId(chat.id, "Chat ID"))}
                    >
                      Copy chat ID
                    </MenuItem>
                    <div className="my-1 h-px bg-line" />
                    <ReadOnlyDisabled><PauseChatMenuItem chatId={chat.id} onDone={() => choose(() => {})} /></ReadOnlyDisabled>
                    <MenuItem
                      icon={<Activity />}
                      title={
                        processCount
                          ? `${processCount} process${processCount === 1 ? "" : "es"} across this chat branch`
                          : "No running processes"
                      }
                      onClick={() => choose(() => openOverlay("processes"))}
                    >
                      {processCount
                        ? `Running processes (${processCount})…`
                        : "No running processes"}
                    </MenuItem>
                    <ReadOnlyDisabled>
                    <MenuItem
                      icon={<Skull />}
                      className={cn(
                        processCount > 0 &&
                          "!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger",
                      )}
                      disabled={processCount === 0 || killing}
                      title={processCount ? killTip : "No processes to kill"}
                      onClick={() => choose(() => void onKillProcesses())}
                    >
                      {processCount
                        ? `Kill branch processes (${processCount})`
                        : "No processes to kill"}
                    </MenuItem>
                    <div className="my-1 h-px bg-line" />
                    <MenuItem
                      icon={<Trash2 />}
                      className="!text-danger hover:!text-danger hover:bg-danger/10 [&_span]:text-danger"
                      onClick={() => choose(() => setConfirmDelete(true))}
                    >
                      Delete chat
                    </MenuItem>
                    </ReadOnlyDisabled>
                  </div>
                );
              }}
            </Popover>
          </div>
        </div>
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
