/**
 * When the shell's entrance fires, and what clock it hands a stylesheet.
 *
 * Two halves, and both guard something no fast local reload will ever show you.
 *
 * The LIFECYCLE: the entrance is the later of "the splash is gone" and "the
 * shell is in the document". A good boot only ever exercises one ordering of
 * those, so the other — the capped boot, the PWA opened before its server, the
 * sign-in form — is exactly the one that would regress unnoticed.
 *
 * The CLOCK: `--shell-entrance-at` promises a choreography how long the shell
 * stays covered by the iris. That number is a copy of a literal in index.html's
 * exit rules, and a copy that drifts makes every piece of an entrance land
 * early or late against an edge it was timed to — by an amount small enough to
 * read as "the animation feels off" rather than as a bug.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BOOT_SPLASH_EXIT_MS } from "../lib/bootSplash.js";
import {
  BOOT_APERTURE_OPENS_AT_MS,
  BOOT_APERTURE_OPEN_MS,
  SHELL_ENTRANCE_BUDGET_MS,
  SHELL_ENTRANCE_INITIAL,
  noteShellMounted,
  noteShellUnmounted,
  noteSplashLifted,
  reduceShellEntrance,
  replayShellEntrance,
  shellEntranceWindowMs,
  useShellEntrance,
  type ShellEntranceEvent,
  type ShellEntranceState,
} from "./shellEntrance.js";

const run = (...events: ShellEntranceEvent[]): ShellEntranceState =>
  events.reduce(reduceShellEntrance, SHELL_ENTRANCE_INITIAL);

describe("reduceShellEntrance", () => {
  it("waits under the splash, then enters through the iris", () => {
    // The normal boot. Mounting is not the entrance: the shell is behind an
    // opaque plate, and an animation started here is over before it is seen.
    expect(run("shell-mounted").entrance).toBe("pending");
    expect(run("shell-mounted", "splash-lifted").entrance).toBe("aperture");
  });

  it("stays owed when the splash lifts onto something that is not the shell", () => {
    // Sign-in form, first-run wizard, ConnectingScreen, the capped boot's
    // BootScreen. The splash is gone and there is still nothing to enter.
    const lifted = run("splash-lifted");
    expect(lifted.entrance).toBe("pending");
    expect(lifted.splashUp).toBe(false);
  });

  it("enters directly when the shell arrives after the splash has gone", () => {
    expect(run("splash-lifted", "shell-mounted").entrance).toBe("direct");
  });

  it("does not enter a shell that left again before the splash lifted", () => {
    // An OAuth consent page replaces the shell branch outright. What the iris
    // opens onto is that page, so the entrance is still owed to the shell.
    const s = run("shell-mounted", "shell-unmounted", "splash-lifted");
    expect(s.entrance).toBe("pending");
    expect(reduceShellEntrance(s, "shell-mounted").entrance).toBe("direct");
  });

  it("survives StrictMode's unmount-and-remount without cancelling or restarting", () => {
    // Dev double-invokes every effect. Cancelling on the unmount would mean
    // the entrance never plays for the people building it; restarting on the
    // remount would arm a second window.
    const entering = run("splash-lifted", "shell-mounted");
    const bounced = [
      "shell-unmounted" as const,
      "shell-mounted" as const,
    ].reduce(reduceShellEntrance, entering);
    expect(bounced.entrance).toBe("direct");
    expect(bounced).toEqual(entering);
  });

  it("ends when its window does, and only then", () => {
    expect(run("shell-mounted", "splash-lifted", "window-elapsed").entrance).toBe("done");
    // A stray timer must not be able to spend the entrance before it happens.
    expect(run("window-elapsed").entrance).toBe("pending");
  });

  it("happens once per page load", () => {
    // Sign out and back in: the shell remounts with no splash up, which is the
    // direct route's exact precondition — and it is a navigation, not a boot.
    const done = run("shell-mounted", "splash-lifted", "window-elapsed");
    const again = ["shell-unmounted" as const, "shell-mounted" as const].reduce(
      reduceShellEntrance,
      done,
    );
    expect(again.entrance).toBe("done");
  });

  it("hands back the same object when nothing changed", () => {
    // Callers use identity as "was that a transition", so a no-op that
    // allocates would re-arm the window on every repeat.
    const s = run("shell-mounted", "splash-lifted");
    expect(reduceShellEntrance(s, "splash-lifted")).toBe(s);
    expect(reduceShellEntrance(s, "shell-mounted")).toBe(s);
    expect(reduceShellEntrance(SHELL_ENTRANCE_INITIAL, "shell-unmounted")).toBe(
      SHELL_ENTRANCE_INITIAL,
    );
    expect(reduceShellEntrance(SHELL_ENTRANCE_INITIAL, "window-elapsed")).toBe(
      SHELL_ENTRANCE_INITIAL,
    );
  });
});

describe("shellEntranceWindowMs", () => {
  it("gives both routes the same time IN VIEW", () => {
    // The aperture route spends the iris's delay covered, so its window is
    // longer by exactly that — otherwise the route with the better staging
    // would be the one whose choreography gets cut short.
    expect(shellEntranceWindowMs("direct")).toBe(SHELL_ENTRANCE_BUDGET_MS);
    expect(shellEntranceWindowMs("aperture") - shellEntranceWindowMs("direct")).toBe(
      BOOT_APERTURE_OPENS_AT_MS,
    );
  });
});

describe("the store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useShellEntrance.setState(SHELL_ENTRANCE_INITIAL, true);
  });
  afterEach(() => {
    // Run any window still open so its timer cannot fire into the next test.
    vi.runAllTimers();
    vi.useRealTimers();
  });

  it("holds the aperture entrance for its window, then closes it", () => {
    noteShellMounted();
    noteSplashLifted();
    expect(useShellEntrance.getState().entrance).toBe("aperture");
    vi.advanceTimersByTime(shellEntranceWindowMs("aperture") - 1);
    expect(useShellEntrance.getState().entrance).toBe("aperture");
    vi.advanceTimersByTime(1);
    expect(useShellEntrance.getState().entrance).toBe("done");
  });

  it("does not re-arm the window when StrictMode bounces the mount", () => {
    noteSplashLifted();
    noteShellMounted();
    vi.advanceTimersByTime(shellEntranceWindowMs("direct") - 100);
    noteShellUnmounted();
    noteShellMounted();
    // Still the first window: 100ms left, not a fresh one.
    vi.advanceTimersByTime(100);
    expect(useShellEntrance.getState().entrance).toBe("done");
  });

  it("replays after the real entrance is spent, and closes that window too", () => {
    noteShellMounted();
    noteSplashLifted();
    vi.runAllTimers();
    expect(useShellEntrance.getState().entrance).toBe("done");

    replayShellEntrance();
    expect(useShellEntrance.getState().entrance).toBe("direct");
    vi.advanceTimersByTime(shellEntranceWindowMs("direct"));
    expect(useShellEntrance.getState().entrance).toBe("done");
  });
});

/**
 * LF, whatever the checkout says — `core.autocrlf` hands out a CRLF working
 * copy on Windows. See the same helper in lib/bootMarkSchedule.test.ts.
 */
const html = readFileSync(
  fileURLToPath(new URL("../../index.html", import.meta.url)),
  "utf8",
).replace(/\r\n/g, "\n");

/** `<name> <duration>ms cubic-bezier(…) <delay>ms forwards`, off an exit rule. */
function exitTiming(name: string): { duration: number; delay: number } {
  const m = new RegExp(`${name} (\\d+)ms cubic-bezier\\([^)]*\\) (\\d+)ms forwards`).exec(html);
  if (!m) throw new Error(`no '${name} <ms> cubic-bezier(…) <ms> forwards' in index.html`);
  return { duration: Number(m[1]), delay: Number(m[2]) };
}

function rootVarMs(name: string): number {
  const m = new RegExp(`${name}: (\\d+)ms;`).exec(html);
  if (!m) throw new Error(`no '${name}: <n>ms;' in index.html`);
  return Number(m[1]);
}

describe("the clock index.html publishes", () => {
  it("opens the hole and its ring on one schedule", () => {
    // The premise of having a single pair of numbers to publish at all.
    expect(exitTiming("boot-splash-hole")).toEqual(exitTiming("boot-splash-open"));
  });

  it("publishes the iris's own delay and duration, not a remembered copy", () => {
    const iris = exitTiming("boot-splash-hole");
    expect(rootVarMs("--boot-open-at")).toBe(iris.delay);
    expect(rootVarMs("--boot-open-ms")).toBe(iris.duration);
  });

  it("agrees with the constants the window is computed from", () => {
    expect(BOOT_APERTURE_OPENS_AT_MS).toBe(rootVarMs("--boot-open-at"));
    expect(BOOT_APERTURE_OPEN_MS).toBe(rootVarMs("--boot-open-ms"));
  });

  it("covers the shell for the iris's delay on the aperture route, and not at all otherwise", () => {
    expect(rootVarMs("--shell-entrance-at")).toBe(0);
    expect(html).toContain(
      'html[data-shell-entrance="aperture"] { --shell-entrance-at: var(--boot-open-at); }',
    );
  });

  it("keeps the splash in the document until the iris has finished opening", () => {
    // `BOOT_SPLASH_EXIT_MS` is when the plate is REMOVED. Shorter than the
    // open and the last of it is a cut, in front of a choreography timed to it.
    expect(BOOT_SPLASH_EXIT_MS).toBeGreaterThanOrEqual(
      BOOT_APERTURE_OPENS_AT_MS + BOOT_APERTURE_OPEN_MS,
    );
  });

  it("outlasts the iris, so the last piece uncovered still has time to land", () => {
    expect(shellEntranceWindowMs("aperture")).toBeGreaterThan(
      BOOT_APERTURE_OPENS_AT_MS + BOOT_APERTURE_OPEN_MS,
    );
  });
});
