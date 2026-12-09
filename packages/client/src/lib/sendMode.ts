/**
 * What Send does to a turn that is ALREADY RUNNING, and which chord picks it.
 *
 * Three behaviours, and the whole point of splitting them is that mid-turn they
 * are genuinely different intentions — not three routes to the same place:
 *
 *   - `steer`     "also do this" — the agent sees it mid-thought, this turn.
 *   - `queue`     "when you're done" — held back so it doesn't derail the turn.
 *   - `interrupt` "stop, do this instead" — the turn is cut off first.
 *
 * NONE of it applies to an idle chat. There is nothing to steer, hold behind or
 * cut off, so every chord just sends — which is why {@link sendModeFromKey}
 * takes `running` and returns the plain default when it is false.
 *
 * The server owns the behaviour (`SendMode` in shared, `pendingSends` in the
 * broker). This file owns only the presentation: labels, the key hints, and the
 * event → mode mapping the composer's `handleKeyDown` asks for. WHICH chords
 * those are is the user's call now — see `lib/keybinds`, where they are the
 * three `composer.*` rows.
 */
import { DEFAULT_SEND_MODE, type SendMode } from "@dispatch/shared";
import { isApple } from "./submitHint.js";
import {
  chordFromEvent,
  formatChord,
  resolveKeybinds,
  type KeyLike,
  type KeybindId,
  type KeybindMap,
} from "./keybinds.js";

export { DEFAULT_SEND_MODE, type SendMode };

/** Menu order: gentlest first, most destructive last — nobody mis-clicks up. */
export const SEND_MODES: readonly SendMode[] = ["steer", "queue", "interrupt"];

/** Button/menu label. Verbs, because each row DOES the thing when clicked. */
export const SEND_MODE_LABEL: Record<SendMode, string> = {
  steer: "Steer",
  queue: "Queue",
  interrupt: "Interrupt",
};

/** One line of menu detail: what it does to the turn in flight. */
export const SEND_MODE_BLURB: Record<SendMode, string> = {
  steer: "Inject into the running turn — the agent reads it mid-thought.",
  queue: "Hold it back, then send when this turn finishes.",
  interrupt: "Stop the turn now and send this instead.",
};

/** Which binding drives each mode. `steer` is Send itself — see {@link sendModeFromKey}. */
const MODE_ACTION: Record<SendMode, KeybindId> = {
  steer: "composer.send",
  queue: "composer.queue",
  interrupt: "composer.interrupt",
};

/** The shipped chords — what a caller that passes no map (tests, cold paths) gets. */
const defaults = (apple: boolean) => resolveKeybinds({}, apple);

/**
 * The chord for `mode`, spelled for THIS machine — `""` when the user unbound it,
 * so a menu shows no hint rather than one that lies.
 */
export function sendModeKeyHint(
  mode: SendMode,
  apple = isApple(),
  bindings: KeybindMap = defaults(apple),
): string {
  return formatChord(bindings[MODE_ACTION[mode]], apple);
}

/**
 * Which mode a keydown asks for, or `null` for "not a send — leave the event
 * alone".
 *
 * The Send chord deliberately resolves to the app DEFAULT rather than hard-coding
 * `steer`: it is the same action as clicking the button, and a user who set the
 * default to Queue would otherwise find the main chord and the main button
 * disagreeing. The two explicit chords always mean exactly what they say.
 *
 * Idle, there is no turn to steer, queue behind or interrupt, so every chord
 * just SENDS — a chord that silently stopped working the moment the agent went
 * idle would read as the composer being broken. The one exception is a Queue
 * chord that is also a newline key (the shipped ⇧↵): idle, it stays the newline
 * the editor has always inserted. A binding that stole it outright would cost
 * every multi-line message to buy a mid-turn shortcut.
 */
export function sendModeFromKey(
  event: KeyLike,
  {
    running,
    appDefault,
    apple = isApple(),
    bindings = defaults(apple),
  }: { running: boolean; appDefault: SendMode; apple?: boolean; bindings?: KeybindMap },
): SendMode | null {
  const chord = chordFromEvent(event, apple);
  if (!chord) return null;
  // Precedence send → interrupt → queue, so two composer rows on one chord
  // (which Settings flags) still resolve to the least surprising thing: a send.
  if (chord === bindings["composer.send"]) return running ? appDefault : DEFAULT_SEND_MODE;
  if (chord === bindings["composer.interrupt"]) return running ? "interrupt" : DEFAULT_SEND_MODE;
  if (chord === bindings["composer.queue"]) {
    if (running) return "queue";
    return chord === "enter" || chord === "shift+enter" ? null : DEFAULT_SEND_MODE;
  }
  return null;
}
