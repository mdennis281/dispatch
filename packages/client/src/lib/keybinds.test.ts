import { describe, it, expect } from "vitest";
import {
  KEYBIND_ACTIONS,
  actionForChord,
  canonicalChord,
  chordFromEvent,
  formatChord,
  keybindConflicts,
  newlineChords,
  resolveKeybinds,
  type KeyLike,
} from "./keybinds.js";

function ev(key: string, code: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods };
}

describe("chordFromEvent", () => {
  it("reads ⌘ as mod on a Mac and Ctrl as mod everywhere else", () => {
    expect(chordFromEvent(ev("k", "KeyK", { metaKey: true }), true)).toBe("mod+k");
    expect(chordFromEvent(ev("k", "KeyK", { ctrlKey: true }), false)).toBe("mod+k");
    // On a Mac ⌃ is its own key, so it stays distinct from ⌘.
    expect(chordFromEvent(ev("Enter", "Enter", { ctrlKey: true }), true)).toBe("ctrl+enter");
  });

  it("reads the physical key, so Shift and Option can't rewrite it", () => {
    // Shift+, is `<` on a US layout; Option+N is a dead key on a Mac.
    expect(chordFromEvent(ev("<", "Comma", { ctrlKey: true, shiftKey: true }), false)).toBe(
      "mod+shift+,",
    );
    expect(chordFromEvent(ev("Dead", "KeyN", { altKey: true }), true)).toBe("alt+n");
    expect(chordFromEvent(ev("?", "Slash", { metaKey: true, shiftKey: true }), true)).toBe(
      "mod+shift+/",
    );
  });

  it("reads the key's LABEL, not its QWERTY position, on other layouts", () => {
    // Dvorak: the key labelled K sits where QWERTY has V.
    expect(chordFromEvent(ev("k", "KeyV", { ctrlKey: true }), false)).toBe("mod+k");
    expect(chordFromEvent(ev("f", "KeyY", { metaKey: true }), true)).toBe("mod+f");
    // AZERTY: `,` sits where QWERTY has M; A and Q are swapped.
    expect(chordFromEvent(ev(",", "KeyM", { ctrlKey: true }), false)).toBe("mod+,");
    expect(chordFromEvent(ev("a", "KeyQ", { ctrlKey: true }), false)).toBe("mod+a");
    // Shift+Ctrl+O still reads as o, whatever case the browser reports.
    expect(chordFromEvent(ev("O", "KeyS", { ctrlKey: true, shiftKey: true }), false)).toBe(
      "mod+shift+o",
    );
  });

  it("falls back to the physical key only where a modifier rewrote the label", () => {
    // Shift+= is `+` on a US layout: the key is still `=`.
    expect(chordFromEvent(ev("+", "Equal", { ctrlKey: true, shiftKey: true }), false)).toBe(
      "mod+shift+=",
    );
    // Option makes a non-ASCII character on a Mac.
    expect(chordFromEvent(ev("˚", "KeyK", { metaKey: true, altKey: true }), true)).toBe(
      "mod+alt+k",
    );
  });

  it("is not a chord yet while only a modifier is down, mid-IME, or with the Windows key", () => {
    expect(chordFromEvent(ev("Shift", "ShiftLeft", { shiftKey: true }), false)).toBeNull();
    expect(chordFromEvent(ev("Enter", "Enter", { isComposing: true }), false)).toBeNull();
    expect(chordFromEvent(ev("k", "KeyK", { metaKey: true }), false)).toBeNull();
  });

  it("names the + key rather than spelling an unsplittable mod++", () => {
    expect(chordFromEvent(ev("+", "NumpadAdd", { ctrlKey: true }), false)).toBe("mod+plus");
  });
});

describe("canonicalChord", () => {
  it("orders modifiers and accepts the common aliases", () => {
    expect(canonicalChord("shift+cmd+K", true)).toBe("mod+shift+k");
    expect(canonicalChord("option+ctrl+enter", true)).toBe("ctrl+alt+enter");
  });

  it("folds ctrl into mod off a Mac, where they are the same key", () => {
    expect(canonicalChord("ctrl+enter", false)).toBe("mod+enter");
  });

  it("rejects what isn't a chord", () => {
    expect(canonicalChord("hyper+k", false)).toBeNull();
    expect(canonicalChord("", false)).toBeNull();
  });
});

describe("formatChord", () => {
  it("spells a Mac chord in Apple's glyph order and anything else in words", () => {
    expect(formatChord("mod+shift+alt+k", true)).toBe("⌥⇧⌘K");
    expect(formatChord("mod+shift+alt+k", false)).toBe("Ctrl+Alt+Shift+K");
    expect(formatChord("enter", false)).toBe("↵");
    expect(formatChord("mod+,", true)).toBe("⌘,");
  });

  it("never names the other platform's modifier", () => {
    for (const a of KEYBIND_ACTIONS) {
      if (!a.defaultChord) continue;
      expect(formatChord(a.defaultChord, true)).not.toContain("Ctrl");
      expect(formatChord(a.defaultChord, false)).not.toContain("⌘");
    }
  });
});

describe("resolveKeybinds", () => {
  it("ships with no two actions on one chord", () => {
    for (const apple of [true, false]) {
      expect(keybindConflicts(resolveKeybinds({}, apple)).size).toBe(0);
    }
  });

  it("lets an override replace a default, and null unbind it", () => {
    const b = resolveKeybinds({ "palette.toggle": "mod+p", "chat.find": null }, false);
    expect(b["palette.toggle"]).toBe("mod+p");
    expect(b["chat.find"]).toBeNull();
    expect(actionForChord("mod+k", "global", b)).toBeNull();
    expect(actionForChord("mod+p", "global", b)).toBe("palette.toggle");
  });

  it("moves Queue off ⇧↵ when Send takes ↵, so a newline survives a running turn", () => {
    const b = resolveKeybinds({ "composer.send": "enter" }, false);
    expect(b["composer.queue"]).toBe("alt+enter");
    expect(newlineChords(b)).toEqual(["shift+enter"]);
    expect(keybindConflicts(b).size).toBe(0);
  });

  it("never moves a Queue the user bound by hand — that clash is theirs to see", () => {
    const b = resolveKeybinds({ "composer.send": "enter", "composer.queue": "shift+enter" }, false);
    expect(b["composer.queue"]).toBe("shift+enter");
  });

  it("reports a chord bound twice", () => {
    const b = resolveKeybinds({ "settings.app": "mod+k" }, false);
    expect(keybindConflicts(b).get("mod+k")).toEqual(["palette.toggle", "settings.app"]);
  });

  it("only matches actions of the asked-for scope", () => {
    const b = resolveKeybinds({}, false);
    expect(actionForChord("mod+enter", "global", b)).toBeNull();
    expect(actionForChord("mod+enter", "composer", b)).toBe("composer.send");
  });
});
