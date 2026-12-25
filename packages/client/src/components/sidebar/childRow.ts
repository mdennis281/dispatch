import type { Chat } from "@dispatch/shared";

/** Everything a folded row takes, whichever of the two kinds it is. */
export interface ChildRowProps {
  chat: Chat;
  /** Nesting level, at least 1 — picks this row's indent and its chevron's x. */
  depth: number;
  active: boolean;
  needsInput: boolean;
  now: number;
  runtimeMs: number;
  /** Everything folded under THIS row, at any depth. Empty means no chevron. */
  childChats: readonly Chat[];
  childrenNeedInput: boolean;
  expanded: boolean;
  /**
   * Some children are drawn even while `expanded` is false — the live ones
   * ({@link isLive}). The toggle then reveals the rest rather than the first.
   */
  liveShown: boolean;
  onToggleChildren: () => void;
  onClick: () => void;
}

/**
 * Tip for a fold control. One string, three rows: the tray button on the
 * top-level row and the chevron on both child rows all say the same thing.
 * When live rows are already showing, the toggle is about the REST of them.
 */
export function foldTip(folded: string, expanded: boolean, liveShown: boolean): string {
  if (expanded) return liveShown ? "Show live chats only" : `Hide ${folded}`;
  return liveShown ? `Show all — ${folded}` : `Show ${folded}`;
}
