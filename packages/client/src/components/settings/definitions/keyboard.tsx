/**
 * Settings → Keyboard: which key sends, and every other shortcut — one setting
 * per shortcut, so searching "palette" or "new chat" lands on its recorder.
 *
 * Per browser and applied immediately, like Appearance — deliberately NOT part
 * of the settings draft; see `stores/keybinds` for why.
 *
 * The send chord gets its own control at the top rather than only a row in the
 * list, because it is the one setting here people actually come looking for
 * ("let me send with Enter"), and the presets are the four everyone means. The
 * row in the list below is the same binding — set it either way.
 */
import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { Button } from "../../ui/Button.js";
import { IconButton } from "../../ui/IconButton.js";
import { Kbd } from "../../ui/Kbd.js";
import {
  KEYBIND_ACTIONS,
  KEYBIND_BY_ID,
  chordFromEvent,
  formatChord,
  hasCommandModifier,
  isBrowserOwned,
  keybindConflicts,
  newlineChords,
  type KeybindAction,
  type KeybindId,
  type KeybindMap,
} from "../../../lib/keybinds.js";
import { isApple } from "../../../lib/submitHint.js";
import { useKeybindMap, useKeybinds } from "../../../stores/keybinds.js";
import { custom, group, segmented, type SectionSettings, type SettingGroup } from "../schema/types.js";

export function keyboardSettings(): SectionSettings {
  const groups = [...new Set(KEYBIND_ACTIONS.map((a) => a.group))];
  return {
    section: "keybinds",
    groups: [
      group(undefined, [
        segmented<string>({
          id: "keybinds.send",
          label: "Send messages with",
          description: "Which key sends a message from the composer. The other one starts a new line.",
          keywords: "enter submit send newline composer return",
          scope: "browser",
          useControl: () => {
            const apple = isApple();
            const bindings = useKeybindMap();
            const setBinding = useKeybinds((s) => s.setBinding);
            const newlines = newlineChords(bindings).map((c) => formatChord(c, apple));
            return {
              value: bindings["composer.send"] ?? "",
              set: (chord) => setBinding("composer.send", chord),
              hint: newlines.length ? `new line: ${newlines.join(" or ")}` : undefined,
              // ⌃↵ only exists as a separate key on a Mac; everywhere else it IS mod↵.
              segments: [
                { value: "enter", label: "Enter" },
                { value: "mod+enter", label: formatChord("mod+enter", apple) },
                ...(apple ? [{ value: "ctrl+enter", label: formatChord("ctrl+enter", apple) }] : []),
                { value: "mod+alt+enter", label: formatChord("mod+alt+enter", apple) },
              ],
            };
          },
        }),
      ]),
      ...groups.map(
        (title): SettingGroup =>
          group(
            title,
            KEYBIND_ACTIONS.filter((a) => a.group === title).map((action) =>
              custom({
                id: `keybinds.${action.id}`,
                label: action.label,
                description: action.description,
                keywords: "shortcut hotkey keybind key",
                scope: "browser",
                layout: "row",
                Component: () => <ShortcutControl action={action} />,
                useAnnotations: () => ({ note: <ShortcutWarning action={action} /> }),
              }),
            ),
          ),
      ),
      group(undefined, [
        custom({
          id: "keybinds.reset",
          label: "Reset all shortcuts",
          description: "Put every shortcut back to the one it shipped with.",
          keywords: "default restore keybinds",
          scope: "browser",
          layout: "row",
          Component: ResetAll,
        }),
      ]),
    ],
  };
}

function ResetAll() {
  const overrides = useKeybinds((s) => s.overrides);
  const resetAll = useKeybinds((s) => s.resetAll);
  return (
    <Button leftIcon={<RotateCcw />} disabled={Object.keys(overrides).length === 0} onClick={resetAll}>
      Reset all
    </Button>
  );
}

/** The one thing worth saying about a row's binding, if anything is wrong with it. */
function warningFor(
  action: KeybindAction,
  bindings: KeybindMap,
  conflicts: Map<string, KeybindId[]>,
  apple: boolean,
): string | null {
  const chord = bindings[action.id as KeybindId];
  if (!chord) return null;
  const others = (conflicts.get(chord) ?? []).filter((id) => id !== action.id);
  if (others.length) {
    return `Also bound to ${others.map((id) => KEYBIND_BY_ID.get(id)!.label).join(", ")}.`;
  }
  if (
    action.id === "composer.queue" &&
    chord === "shift+enter" &&
    bindings["composer.send"] === "enter"
  ) {
    return `With Enter sending, ${formatChord("shift+enter", apple)} is your only new line — mid-turn it will queue instead.`;
  }
  if (isBrowserOwned(chord)) return "A browser tab never receives this one; it only works in the installed app.";
  if (action.scope === "global" && !hasCommandModifier(chord)) {
    return "No ⌘/Ctrl/Alt, so it won't fire while you're typing in a field.";
  }
  return null;
}

function ShortcutWarning({ action }: { action: KeybindAction }) {
  const bindings = useKeybindMap();
  const warning = warningFor(action, bindings, keybindConflicts(bindings), isApple());
  if (!warning) return null;
  return (
    <span className="flex items-center gap-1 text-warn [&_svg]:size-3 [&_svg]:shrink-0">
      <TriangleAlert />
      {warning}
    </span>
  );
}

function ShortcutControl({ action }: { action: KeybindAction }) {
  const apple = isApple();
  const id = action.id as KeybindId;
  const bindings = useKeybindMap();
  const overridden = useKeybinds((s) => id in s.overrides);
  const setBinding = useKeybinds((s) => s.setBinding);
  const resetBinding = useKeybinds((s) => s.resetBinding);
  const defaultLabel = action.defaultChord ? formatChord(action.defaultChord, apple) : "unbound";
  return (
    <div className="flex items-center gap-1.5">
      {overridden && (
        <IconButton tip={`Reset to ${defaultLabel}`} onClick={() => resetBinding(id)}>
          <RotateCcw />
        </IconButton>
      )}
      <ChordRecorder chord={bindings[id]} label={action.label} onRecord={(c) => setBinding(id, c)} />
    </div>
  );
}

/**
 * Click, then press the chord. Esc cancels; Backspace/Delete on their own
 * unbind. Tab is left alone so the recorder can't trap keyboard focus.
 *
 * The keydown is stopped HERE, before it reaches the window — otherwise
 * recording ⌘K would also open the palette, and recording the Settings chord
 * would navigate away from the page you're recording it on.
 */
function ChordRecorder({
  chord,
  label,
  onRecord,
}: {
  chord: string | null;
  label: string;
  onRecord: (chord: string | null) => void;
}) {
  const apple = isApple();
  const [recording, setRecording] = useState(false);
  // A chord ending in Space/Enter would otherwise re-"click" the focused button
  // on its way up and start a second recording the instant the first ended.
  const swallowClick = useRef(false);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!recording) return;
    const bare = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      setRecording(false);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (bare && e.key === "Escape") {
      setRecording(false);
      return;
    }
    if (bare && (e.key === "Backspace" || e.key === "Delete")) {
      onRecord(null);
      setRecording(false);
      return;
    }
    const next = chordFromEvent(e.nativeEvent, apple);
    if (!next) return; // a modifier on its own — still building the chord
    swallowClick.current = true;
    onRecord(next);
    setRecording(false);
  };

  return (
    <Button
      variant={recording ? "primary" : "default"}
      className="min-w-[96px] shrink-0"
      aria-label={
        recording
          ? `Recording a shortcut for ${label}. Press keys, Escape to cancel, Backspace to unbind.`
          : `${label}: ${chord ? formatChord(chord, apple) : "unbound"}. Click to change.`
      }
      onClick={() => {
        if (swallowClick.current) {
          swallowClick.current = false;
          return;
        }
        setRecording(true);
      }}
      onKeyDown={onKeyDown}
      onKeyUp={() => {
        swallowClick.current = false;
      }}
      onBlur={() => setRecording(false)}
    >
      {recording ? (
        "Press keys…"
      ) : chord ? (
        <Kbd>{formatChord(chord, apple)}</Kbd>
      ) : (
        <span className="text-faint">Unbound</span>
      )}
    </Button>
  );
}
