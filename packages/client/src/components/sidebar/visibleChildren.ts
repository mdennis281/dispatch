import type { Chat } from "@dispatch/shared";
import { chatSection, type ChatBranch } from "../../stores/chats.js";

/**
 * Whether a folded chat is drawn even while its parent's fold is closed.
 *
 * A fold never hides the transcript that's on screen. The PRs panel links
 * straight to a reviewer chat, and landing there with its parent collapsed left
 * the sidebar with no row for what you were looking at.
 *
 * Nor does it hide a chat that is LIVE — one waiting on an answer or one still
 * working. Either files the whole branch under "Needs input" or "Working"
 * ({@link chatSection} via `ChatBranch.section`), so the parent sat in that
 * queue with a dot or a spinner and the row actually doing the thing folded
 * away behind a chevron. Keyed on the SAME predicate that filed it there, plus
 * the attention set the dot reads, so what's shown can never disagree with the
 * queue the row is drawn in.
 *
 * Only the live rows, though — not the whole fold. A parent with three
 * questions under it and twelve finished reviews is filed under "Needs input"
 * for the three; the twelve stay behind the chevron, where the reader who wants
 * them has always found them. See {@link visibleChildren}.
 */
function isLive(chat: Chat, activeChatId: string | null, attentionByChat: Set<string>): boolean {
  if (chat.id === activeChatId || attentionByChat.has(chat.id)) return true;
  const section = chatSection(chat);
  return section === "attention" || section === "working";
}

/**
 * The child branches a fold draws right now: every one of them once it's been
 * expanded, otherwise just those with a live chat somewhere inside — the
 * branch is drawn, not only the live leaf, so the rows between the root and a
 * live grandchild are there to show which sub-branch it belongs to. Each level
 * then applies the same rule to its own children, so an unexpanded path down
 * to a live grandchild shows nothing but that path.
 */
export function visibleChildren(
  children: ChatBranch[],
  expanded: boolean,
  activeChatId: string | null,
  attentionByChat: Set<string>,
): { shown: ChatBranch[]; live: boolean } {
  const live = children.filter((b) =>
    [b.chat, ...b.descendants].some((c) => isLive(c, activeChatId, attentionByChat)),
  );
  return { shown: expanded ? children : live, live: live.length > 0 };
}
