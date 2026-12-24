import { useState } from "react";
import type { SubscriptionStatus } from "@dispatch/shared";
import type { ComposerControl } from "../../../../lib/composerPrefs.js";

/**
 * Which page the composer-options surface is showing. `root` is a plain list of
 * every control — the menu is the one place that always has all of them, whether
 * or not the toolbar had room — and each of the others is one control's own menu
 * drilled into IN PLACE. `customize` is where you choose what the toolbar tries
 * to show, nested a level down because it is a setting, not a thing you reach
 * for mid-turn.
 */
export type ConfigView = "root" | ComposerControl | "customize" | "voice";

export type OptionsMenuState = ReturnType<typeof useOptionsMenu>;

/**
 * Where the options menu is. Held by the composer rather than the menu because the
 * phone's sheet is drawn outside the toolbar that opens it, and because the model menu's
 * drill-in is the same one in the toolbar's own popover.
 */
export function useOptionsMenu() {
  // Which provider's accounts the model menu has drilled into, if any. Swapped
  // IN PLACE for the same reason `moreView` is — never a popover in a popover.
  const [brainProvider, setBrainProvider] = useState<SubscriptionStatus["provider"] | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  // The options surface is ONE surface that swaps its own content, never a
  // popover inside a popover: the inner one portals to `document.body`, which
  // the outer's outside-click test reads as "outside" (see ui/Popover). That is
  // true of the desktop popover as much as the phone sheet, so both drill.
  const [moreView, setMoreView] = useState<ConfigView>("root");

  return { moreOpen, setMoreOpen, moreView, setMoreView, brainProvider, setBrainProvider };
}
