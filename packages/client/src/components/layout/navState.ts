/**
 * Which bottom-nav slot is lit, and what the Chats slot does when you press it.
 *
 * Both answers are derived from four bits of shell state that live in two
 * different stores, and both used to be inline expressions in the JSX — which is
 * how the bar ended up lying about where you were. `current={pane === "chat"}`
 * is true while the Memory VIEW fills the main area, so the nav claimed you were
 * in the transcript from a screen that isn't one; and nothing at all lit up for
 * the More sheet or for any of the destinations it opens.
 *
 * Pulled out here as pure functions because the client's vitest config is a
 * plain node runner with no DOM (see vitest.config.ts) — a rule expressed as a
 * ternary inside a component can only be checked by rendering it, and a rule
 * expressed here is checked by calling it. The nav's whole job is answering
 * "where am I", so that answer is worth a test.
 */
import type { LayoutMode, Pane } from "../../stores/layout.js";
import type { AppView } from "../../stores/view.js";

/** The four slots in the strip. */
export type NavSlot = "chats" | "ship" | "run" | "more";

/** Everything the nav needs to know about where the app currently is. */
export interface NavPlace {
  mode: LayoutMode;
  view: AppView;
  pane: Pane;
  /** The off-canvas chat picker. Only ever open at `sm`. */
  leftOpen: boolean;
  /** The More sheet. */
  moreOpen: boolean;
  /**
   * Whether a chat is open at all — `visibleChat`, the same bit that decides
   * whether `App` renders a transcript or the empty state.
   *
   * Needed because the picker now closes the chat it was opened over (see
   * `openPicker` in stores/navigation), so "leave the picker" is no longer
   * guaranteed to have anywhere to land. Without this the two controls that
   * close it — the Chats slot and a forward edge swipe — would dismiss the only
   * list on screen to reveal a panel reading "pick a chat from the sidebar".
   */
  hasChat: boolean;
  /** The page is showing one thing rather than its index (`sm` only): see `pageDetail` in stores/view. */
  pageDetail?: boolean;
}

/**
 * The one slot that should read as selected, or `null` for the one destination
 * none of them represents.
 *
 * Exactly one, deliberately. Two lit slots is the same failure as none: a bar
 * that can't be glanced at. So the transient chrome wins over the surface
 * underneath it — the More sheet is what's in front of you while it's open, the
 * chat picker likewise — and below that the view outranks the pane, because
 * `view: "memory"` + `pane: "run"` is representable and only one of the two is
 * on screen.
 *
 * Overlays (running processes) deliberately don't figure. They render at the
 * dialog layer, which is above the nav, so the strip isn't visible — let alone
 * pressable — while one is up, and a highlight nobody can see is a rule nobody
 * can maintain.
 */
export function currentSlot({ view, pane, leftOpen, moreOpen }: NavPlace): NavSlot | null {
  if (moreOpen) return "more";
  // Before `leftOpen`: opening settings leaves the picker's flag alone so that
  // leaving can go back to it, but the picker itself is not on screen. Lit as
  // More, because the sheet is how the bar gets here.
  if (view === "app-settings") return "more";
  if (leftOpen) return "chats";
  // The two full-window views the bar cannot reach: project setup
  // and the homepage. These are where "nothing here is where you are" is the
  // honest answer. Lighting More for the homepage would be the specific lie
  // this module exists to prevent — More does not open it, the brand lockup and
  // the project selector do, and a sheet highlighted for a screen it cannot
  // take you to is a bar that can't be glanced at.
  if (view === "new-project" || view === "home") return null;
  // Everything else that isn't the transcript is something the More sheet opens,
  // and More is the only slot that stands for any of it.
  if (view !== "chat") return "more";
  return pane === "chat" ? "chats" : pane;
}

/**
 * What pressing Chats means right now.
 *
 * One slot, three meanings, because the ☰ and Chat slots it replaces were two
 * controls answering one question — and the ☰ was the only way to reach the
 * picker, so it couldn't just be dropped. The order is "get me back, then show
 * me the list": from anywhere else the press is a return to the transcript you
 * were last reading, and only once you're already there does it start toggling
 * the picker over it. That way the first press is never a surprise and the
 * second one is always the same thing.
 *
 * There is a fourth answer, and it is "nothing": on the picker with no chat
 * open, the list is the deepest surface there is. Closing it would reveal the
 * empty state — a panel whose own copy tells you to pick a chat from the
 * sidebar you just dismissed — so the press is spent instead, the way a tap on
 * the tab you are already on is. `currentSlot` already lights this slot there,
 * so it reads as the current place rather than as a control that failed.
 */
export type ChatsAction = "go-chat" | "open-picker" | "close-picker" | "stay";

export function chatsAction({ mode, view, pane, leftOpen, moreOpen, hasChat }: NavPlace): ChatsAction {
  // Above `sm` the sidebar is an inline column, so there is no picker to toggle
  // and the slot is a plain destination.
  if (mode !== "sm") return "go-chat";
  // Same reason as in `currentSlot`: the flag is kept, the picker is not there.
  if (view === "app-settings") return "go-chat";
  if (leftOpen) return hasChat ? "close-picker" : "stay";
  if (moreOpen || view !== "chat" || pane !== "chat") return "go-chat";
  return "open-picker";
}
