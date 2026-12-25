import { useCallback, useEffect, useRef, useState } from "react";
import { useLongPress } from "../../lib/useLongPress.js";

/** Whether a chat row's action tray is held open by touch, and the presses that open and close it. */
export function useRowTray() {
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

  return { trayHeld, setTrayHeld, railRef, press, trayAction };
}

export type RowTrayState = ReturnType<typeof useRowTray>;
