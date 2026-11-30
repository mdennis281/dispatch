import { useLayoutEffect } from "react";
import { noteShellMounted, noteShellUnmounted } from "../../stores/shellEntrance.js";

/**
 * Reports that the shell is in the document — one of the two edges the shell's
 * entrance is triggered from (stores/shellEntrance.ts).
 *
 * A component rather than a hook in `App` because the shell is one BRANCH of
 * `App`'s render, not a component of its own, and a hook cannot be conditional:
 * called from `App` it would report the sign-in form and the first-run wizard
 * as the shell too.
 *
 * A LAYOUT effect, deliberately. When the splash has already gone the entrance
 * begins on this very mount, and the attribute it sets has to be in force
 * before the browser paints the shell — otherwise the first frame is the shell
 * at rest and the second is its from-pose, which is a flash.
 */
export function ShellEntranceMark(): null {
  useLayoutEffect(() => {
    noteShellMounted();
    return noteShellUnmounted;
  }, []);
  return null;
}
