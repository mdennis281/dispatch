import { useState } from "react";
import { isReviewerChat, type ChatBranch } from "../../stores/chats.js";
import { branchRuntimeMs } from "../../stores/chatRuntime.js";
import { cn } from "../../lib/cn.js";
import { ChatRow } from "./ChatRow.js";
import { ReviewRow } from "./ReviewRow.js";
import { SpawnRow } from "./SpawnRow.js";
import { atDepth, RAIL_INSET } from "./nesting.js";
import { visibleChildren } from "./visibleChildren.js";

/**
 * A chat, and the tree of chats filed under it.
 *
 * Dispatch spawns one reviewer chat PER ROUND, so a PR reviewed four times put
 * four near-identical `review: #135 …` rows in the sidebar — four rows about one
 * change, interleaved by recency with everything else and never next to the chat
 * that made it. Folded under their parent they cost one row and stay one click
 * away.
 *
 * Collapsed by default, and the flag is component state rather than a store:
 * it's where this reader's eye is right now, and nothing else in the app has an
 * opinion about it. A live chat underneath is drawn either way — see
 * {@link isLive}.
 */
export function ChatBranchRows({
  branch,
  activeChatId,
  attentionByChat,
  runtimeByChat,
  now,
  onSelect,
}: {
  branch: ChatBranch;
  activeChatId: string | null;
  attentionByChat: Set<string>;
  runtimeByChat: Record<string, number>;
  now: number;
  onSelect: (id: string) => void;
}) {
  const { chat, children, descendants } = branch;
  const [expanded, setExpanded] = useState(false);
  const { shown, live } = visibleChildren(children, expanded, activeChatId, attentionByChat);

  return (
    <div data-flip-id={chat.id}>
      <ChatRow
        chat={chat}
        active={chat.id === activeChatId}
        needsInput={attentionByChat.has(chat.id)}
        now={now}
        runtimeMs={branchRuntimeMs(runtimeByChat, chat.id, descendants)}
        // `childChats`, not `children`: React reads a `children` prop as the
        // element's body, so passing the list under that name would put it one
        // typo away from being rendered instead of counted.
        childChats={descendants}
        childrenNeedInput={descendants.some((c) => attentionByChat.has(c.id))}
        expanded={expanded}
        liveShown={live}
        onToggleChildren={() => setExpanded((v) => !v)}
        onClick={() => onSelect(chat.id)}
      />
      {shown.length > 0 && (
        <ChildRows
          branches={shown}
          depth={1}
          activeChatId={activeChatId}
          attentionByChat={attentionByChat}
          runtimeByChat={runtimeByChat}
          now={now}
          onSelect={onSelect}
        />
      )}
    </div>
  );
}

/** What every row in the tree needs, whatever depth it is drawn at. */
interface RowContext {
  activeChatId: string | null;
  attentionByChat: Set<string>;
  runtimeByChat: Record<string, number>;
  now: number;
  onSelect: (id: string) => void;
}

/**
 * One level of the tree — the rows at `depth`, and the thread rail they hang off.
 *
 * The rail is drawn once, absolutely, rather than as a border on a padded
 * wrapper: the wrapper's padding would inset the rows, and a child row's
 * highlight has to reach both edges exactly like every other row's. Indentation
 * is the row's own left padding instead.
 */
function ChildRows({
  branches,
  depth,
  ...ctx
}: { branches: ChatBranch[]; depth: number } & RowContext) {
  return (
    <div className="relative">
      <span
        className={cn(
          "pointer-events-none absolute inset-y-0 w-px bg-line-soft",
          atDepth(RAIL_INSET, depth - 1),
        )}
      />
      {branches.map((b) => (
        <ChildBranchRows key={b.chat.id} branch={b} depth={depth} {...ctx} />
      ))}
    </div>
  );
}

/**
 * A folded chat and, when it has any, the chats folded under IT.
 *
 * Two child rows, because they have different things to say. A reviewer's
 * identity is the PR it read and the verdict it left, and neither is in its
 * title; a spawned chat's identity IS its title, and it has no PR to summarise.
 * One row doing both would spend its width on a `#` column that half the
 * children must leave blank.
 *
 * Split on `isReviewerChat` and deliberately NOT on `reviewTargetKey() != null`,
 * which would file a reviewer too old to name its PR in with the spawned chats.
 */
function ChildBranchRows({
  branch,
  depth,
  activeChatId,
  attentionByChat,
  runtimeByChat,
  now,
  onSelect,
}: { branch: ChatBranch; depth: number } & RowContext) {
  const { chat, children, descendants } = branch;
  const [expanded, setExpanded] = useState(false);
  // Same rule as the top-level row, one level down: a live grandchild is drawn
  // through every fold between it and the root, and nothing else is.
  const { shown, live } = visibleChildren(children, expanded, activeChatId, attentionByChat);
  const Row = isReviewerChat(chat) ? ReviewRow : SpawnRow;

  return (
    <>
      <Row
        chat={chat}
        depth={depth}
        active={chat.id === activeChatId}
        needsInput={attentionByChat.has(chat.id)}
        now={now}
        // The whole sub-branch, like the top-level row: a spawned chat's agent
        // time now includes the reviewers reading what it wrote, which is time
        // this chat caused and the only row in a position to say so.
        runtimeMs={branchRuntimeMs(runtimeByChat, chat.id, descendants)}
        childChats={descendants}
        childrenNeedInput={descendants.some((c) => attentionByChat.has(c.id))}
        expanded={expanded}
        liveShown={live}
        onToggleChildren={() => setExpanded((v) => !v)}
        onClick={() => onSelect(chat.id)}
      />
      {shown.length > 0 && (
        <ChildRows
          branches={shown}
          depth={depth + 1}
          activeChatId={activeChatId}
          attentionByChat={attentionByChat}
          runtimeByChat={runtimeByChat}
          now={now}
          onSelect={onSelect}
        />
      )}
    </>
  );
}
