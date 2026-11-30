/**
 * The shell's entrance — the ONE moment the app's chrome first comes into view
 * on a page load, and the trigger an entrance animation hangs off.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 *
 * There was no such moment to point at. The splash had `data-done`, but that is
 * the splash's exit rather than the shell's arrival, and the two are only the
 * same event on a good boot. The shell reaches the screen by two routes:
 *
 *   aperture — the normal one. The shell is mounted and painted BEHIND the
 *              splash, and the splash's iris opens onto it (lib/bootSplash.ts).
 *
 *   direct   — the splash went first, onto something that is not the shell: the
 *              sign-in form, the first-run wizard, `ConnectingScreen`, or the
 *              in-app `BootScreen` a capped or serverless boot lands on. The
 *              shell then replaces that screen whenever it is finally ready,
 *              with no splash left to stage it.
 *
 * Key an entrance on `data-done` and the second route never plays it; key it on
 * the shell mounting and the first route plays it under an opaque plate, over
 * and done before the iris has opened. So the trigger is neither. It is the
 * LATER of "the splash is gone" and "the shell is in the document", and it says
 * which of the two it was waiting for.
 *
 * ── The contract ─────────────────────────────────────────────────────────────
 *
 * For the length of the entrance, and only then, `<html>` carries
 *
 *     data-shell-entrance="aperture" | "direct"
 *
 * and `--shell-entrance-at` (declared beside the exit rules in index.html)
 * resolves to how long the shell stays covered from that instant: the iris's
 * opening delay on the aperture route, `0ms` on the direct one. A choreography
 * is therefore written ONCE, as offsets from that variable, and lands correctly
 * on both routes:
 *
 *     html[data-shell-entrance] .piece {
 *       animation: piece-in 420ms cubic-bezier(…) both;
 *       animation-delay: calc(var(--shell-entrance-at) + 80ms);
 *     }
 *
 * `both` matters: the backwards fill is what holds a piece in its from-pose
 * through the delay, and on the aperture route that delay is spent under the
 * plate. A CSS animation starts when it is APPLIED, so every piece keyed on the
 * attribute shares one t=0 — and on the aperture route that t=0 is the same
 * task that set `data-done`, which is what lets a piece be timed against the
 * iris's edge to the frame.
 *
 * The attribute comes OFF when the window closes, and that is half its value. A
 * finished `both` animation keeps applying its last keyframe, so a `transform`
 * there would go on being the containing block for every `position: fixed`
 * descendant of that piece for as long as the page lived — the trap the splash's
 * own `#root.boot-reveal` rule documents. Removing the attribute drops the
 * animation and the element returns to its plain styles, so a choreography must
 * END on those and must finish inside `shellEntranceWindowMs`.
 *
 * JS that wants the same moment (a FLIP, a count-up) subscribes to the store.
 *
 * ── What it deliberately is not ──────────────────────────────────────────────
 *
 * ONCE PER PAGE LOAD. Signing out and back in remounts the shell, and that is
 * a navigation, not a boot.
 *
 * NOT GATED ON REDUCED MOTION. The attribute is a fact about what happened;
 * whether anything should move is the stylesheet's call, and a choreography
 * belongs inside `@media (prefers-reduced-motion: no-preference)`.
 */
import { create } from "zustand";

/**
 * When the iris starts to open, measured from `data-done`, and how long it
 * takes to clear the corners.
 *
 * COPIES of two literals in index.html's exit rules, which cannot be imported —
 * one side is CSS. `shellEntrance.test.ts` reads both out of the document and
 * fails on drift, the same arrangement `bootMarkSchedule.test.ts` has with the
 * worker's schedule.
 */
export const BOOT_APERTURE_OPENS_AT_MS = 480;
export const BOOT_APERTURE_OPEN_MS = 580;

/**
 * How long a choreography may run once the shell is uncovered.
 *
 * The ceiling the choreography in index.css (SHELL ENTRANCE) is written UNDER,
 * not a description of it: anything still moving when the window closes is cut
 * off mid-flight when the attribute goes. The longest thing there is the brand
 * mark letting go of the ring's colour, 1290ms after the shell is uncovered —
 * `shellEntrance.test.ts` adds that block up and fails if it outgrows this.
 *
 * The slack on top is deliberately small. The attribute is also what holds a
 * `transform` on five regions of the shell, each one a containing block for
 * any `position: fixed` descendant, so it should not outstay the motion.
 */
export const SHELL_ENTRANCE_BUDGET_MS = 1_500;

export type ShellEntranceVia = "aperture" | "direct";

export interface ShellEntranceState {
  /** The boot splash has not started its exit. Starts true: it is in the
   *  document before this module exists. */
  splashUp: boolean;
  /** The shell is in the document right now. */
  shellMounted: boolean;
  /**
   * `pending` — has not happened yet on this page load.
   * a route  — is happening, and that is how the shell came into view.
   * `done`   — has happened, and will not again.
   */
  entrance: "pending" | ShellEntranceVia | "done";
}

export type ShellEntranceEvent =
  | "splash-lifted"
  | "shell-mounted"
  | "shell-unmounted"
  | "window-elapsed";

export const SHELL_ENTRANCE_INITIAL: ShellEntranceState = {
  splashUp: true,
  shellMounted: false,
  entrance: "pending",
};

/** Is this entrance value one of the two routes — i.e. is it under way? */
export function isEntering(entrance: ShellEntranceState["entrance"]): entrance is ShellEntranceVia {
  return entrance === "aperture" || entrance === "direct";
}

/**
 * The whole lifecycle, as a pure function.
 *
 * Pure and tested for the reason `isBootReady` is: every way of getting it
 * wrong is invisible on the boot you are most likely to be watching. An
 * entrance that fires on the wrong edge plays under the plate, or plays twice,
 * or never plays on the one boot slow enough to take the other route — and a
 * fast local reload shows none of them.
 *
 * Returns the SAME object when nothing changed, so a caller can use identity as
 * "was that a transition".
 */
export function reduceShellEntrance(
  s: ShellEntranceState,
  event: ShellEntranceEvent,
): ShellEntranceState {
  switch (event) {
    case "splash-lifted": {
      if (!s.splashUp) return s;
      // Lifted onto the shell: this is the entrance, and the iris stages it.
      // Lifted onto anything else: still owed, to whenever the shell turns up.
      const begins = s.entrance === "pending" && s.shellMounted;
      return { ...s, splashUp: false, entrance: begins ? "aperture" : s.entrance };
    }
    case "shell-mounted": {
      if (s.shellMounted) return s;
      // Under the splash there is nothing to do yet — `splash-lifted` picks it
      // up. With the splash already gone, this mount IS the shell coming into
      // view.
      const begins = s.entrance === "pending" && !s.splashUp;
      return { ...s, shellMounted: true, entrance: begins ? "direct" : s.entrance };
    }
    case "shell-unmounted":
      // Does NOT end an entrance in progress. StrictMode unmounts and remounts
      // every effect once in dev, and an entrance that cancelled on that would
      // never be seen by the people building it.
      return s.shellMounted ? { ...s, shellMounted: false } : s;
    case "window-elapsed":
      return isEntering(s.entrance) ? { ...s, entrance: "done" } : s;
  }
}

/** How long `data-shell-entrance` stays on `<html>` for this route. */
export function shellEntranceWindowMs(via: ShellEntranceVia): number {
  return (via === "aperture" ? BOOT_APERTURE_OPENS_AT_MS : 0) + SHELL_ENTRANCE_BUDGET_MS;
}

export const useShellEntrance = create<ShellEntranceState>(() => SHELL_ENTRANCE_INITIAL);

let windowTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Put a state in force: the attribute, the store, and the window's timer.
 *
 * The attribute goes on BEFORE the store is set. A subscriber that reacts by
 * measuring — a FLIP reading where a piece starts from — must find the
 * from-poses already applied, or it measures the rest pose and animates
 * nothing.
 */
function commit(next: ShellEntranceState): void {
  const prev = useShellEntrance.getState();
  if (next === prev) return;
  // Only when the entrance itself moved. A remount mid-entrance changes
  // `shellMounted` and nothing else, and rewriting an unchanged attribute is
  // three mutation records per StrictMode mount for anything observing <html>.
  // (No document at all under vitest, which runs these suites in node.)
  if (next.entrance !== prev.entrance && typeof document !== "undefined") {
    const root = document.documentElement;
    if (isEntering(next.entrance)) root.dataset.shellEntrance = next.entrance;
    else delete root.dataset.shellEntrance;
  }
  useShellEntrance.setState(next, true);
  if (isEntering(next.entrance) && next.entrance !== prev.entrance) {
    clearTimeout(windowTimer);
    windowTimer = setTimeout(
      () => commit(reduceShellEntrance(useShellEntrance.getState(), "window-elapsed")),
      shellEntranceWindowMs(next.entrance),
    );
  }
}

const send = (event: ShellEntranceEvent) => () =>
  commit(reduceShellEntrance(useShellEntrance.getState(), event));

/**
 * The splash has started its exit — or was never going to make one.
 *
 * Call it in the SAME TASK that sets `data-done`. The aperture route's whole
 * promise is that the choreography and the iris share a t=0, and a tick between
 * them is a tick the two drift apart by.
 */
export const noteSplashLifted = send("splash-lifted");
/** The shell is in the document. From a LAYOUT effect, so on the direct route
 *  the from-poses are in force before the shell's first paint. */
export const noteShellMounted = send("shell-mounted");
export const noteShellUnmounted = send("shell-unmounted");

/**
 * Play the entrance again without reloading. Dev-only by its one caller
 * (main.tsx), and it exists because the alternative is a four-second splash per
 * look at a 400ms animation.
 *
 * `direct` by default: the splash is gone, so replaying `aperture` holds every
 * piece in its from-pose for the iris's delay with no iris covering it — useful
 * for checking that delay, and not what the entrance looks like.
 */
export function replayShellEntrance(via: ShellEntranceVia = "direct"): void {
  const state = useShellEntrance.getState();
  // Off first, with a style flush between, or re-applying an attribute that is
  // still there restarts nothing: a CSS animation only starts when it is
  // APPLIED.
  commit({ ...state, entrance: "done" });
  if (typeof document !== "undefined") void document.documentElement.offsetWidth;
  commit({ ...useShellEntrance.getState(), entrance: via });
}
