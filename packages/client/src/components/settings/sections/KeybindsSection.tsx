import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { RotateCcw, TriangleAlert } from "lucide-react";
import { SegmentedControl } from "../../ui/SegmentedControl.js";
import { SectionLabel } from "../../ui/Panel.js";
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

/**
 * Settings → Keyboard: which key sends, and every other shortcut.
 *
 * Per browser and applied immediately, like Appearance — deliberately NOT part
 * of the settings draft; see `stores/keybinds` for why.
 *
 * The send chord gets its own control at the top rather than only a row in the
 * list, because it is the one setting here people actually come looking for
 * ("let me send with Enter"), and the presets are the four everyone means. The
 * row in the list below is the same binding — set it either way.
 */
export function KeybindsSection() {
  const apple = isApple();
  const bindings = useKeybindMap();
  const overrides = useKeybinds((s) => s.overrides);
  const setBinding = useKeybinds((s) => s.setBinding);
  const resetAll = useKeybinds((s) => s.resetAll);
  const conflicts = keybindConflicts(bindings);

  // ⌃↵ only exists as a separate key on a Mac; everywhere else it IS mod↵.
  const sendPresets = [
    { value: "enter", label: "Enter" },
    { value: "mod+enter", label: formatChord("mod+enter", apple) },
    ...(apple ? [{ value: "ctrl+enter", label: formatChord("ctrl+enter", apple) }] : []),
    { value: "mod+alt+enter", label: formatChord("mod+alt+enter", apple) },
  ];
  const send = bindings["composer.send"];
  const newlines = newlineChords(bindings).map((c) => formatChord(c, apple));

  const groups = [...new Set(KEYBIND_ACTIONS.map((a) => a.group))];

  return (
    <div className="flex flex-col gap-5">
      {/* Not `Field`: that is a <label>, and a label forwards a click on its
          text to its first labelable descendant — here the "Enter" segment, so
          clicking the heading would silently switch Send to Enter. It would also
          rename that button to the heading for a screen reader. */}
      <div role="group" aria-labelledby="kb-send-label">
        <div className="mb-1 flex items-baseline gap-1.5">
          <span id="kb-send-label" className="text-xs font-medium text-secondary">
            Send messages with
          </span>
          {newlines.length > 0 && (
            <span className="ml-auto text-2xs text-faint">new line: {newlines.join(" or ")}</span>
          )}
        </div>
        <SegmentedControl
          size="md"
          value={send ?? ""}
          onChange={(chord) => setBinding("composer.send", chord)}
          segments={sendPresets}
        />
      </div>

      {groups.map((group) => (
        <section key={group} className="flex flex-col">
          <SectionLabel className="px-0 pb-1">{group}</SectionLabel>
          {KEYBIND_ACTIONS.filter((a) => a.group === group).map((action) => (
            <KeybindRow
              key={action.id}
              action={action}
              bindings={bindings}
              overridden={action.id in overrides}
              warning={warningFor(action, bindings, conflicts, apple)}
            />
          ))}
        </section>
      ))}

      {Object.keys(overrides).length > 0 && (
        <div>
          <Button leftIcon={<RotateCcw />} onClick={resetAll}>
            Reset all shortcuts
          </Button>
        </div>
      )}
    </div>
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

function KeybindRow({
  action,
  bindings,
  overridden,
  warning,
}: {
  action: KeybindAction;
  bindings: KeybindMap;
  overridden: boolean;
  warning: string | null;
}) {
  const apple = isApple();
  const id = action.id as KeybindId;
  const setBinding = useKeybinds((s) => s.setBinding);
  const resetBinding = useKeybinds((s) => s.resetBinding);
  const chord = bindings[id];
  const defaultLabel = action.defaultChord ? formatChord(action.defaultChord, apple) : "unbound";

  return (
    <div className="flex items-center gap-3 py-2 cm-hairline-b">
      <div className="min-w-0 flex-1">
        <div className="text-sm text-primary">{action.label}</div>
        <div className="text-xs text-muted">{action.description}</div>
        {warning && (
          <div className="mt-0.5 flex items-center gap-1 text-xs text-warn [&_svg]:size-3 [&_svg]:shrink-0">
            <TriangleAlert />
            {warning}
          </div>
        )}
      </div>
      {overridden && (
        <IconButton tip={`Reset to ${defaultLabel}`} onClick={() => resetBinding(id)}>
          <RotateCcw />
        </IconButton>
      )}
      <ChordRecorder chord={chord} label={action.label} onRecord={(c) => setBinding(id, c)} />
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
