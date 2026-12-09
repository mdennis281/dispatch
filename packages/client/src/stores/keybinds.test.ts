import { describe, it, expect } from "vitest";
import { parseOverrides } from "./keybinds.js";

describe("parseOverrides", () => {
  it("keeps chords and explicit unbinds for known actions", () => {
    expect(parseOverrides('{"composer.send":"enter","chat.find":null}')).toEqual({
      "composer.send": "enter",
      "chat.find": null,
    });
  });

  it("drops ids no release knows and values that aren't chords", () => {
    // A removed action left in storage must not show up as a phantom conflict.
    expect(parseOverrides('{"gone.action":"mod+k","palette.toggle":5}')).toEqual({});
  });

  it("survives anything that isn't an object — a shortcut is not worth failing boot over", () => {
    for (const raw of [null, "", "not json", "[]", "42", "null"]) {
      expect(parseOverrides(raw)).toEqual({});
    }
  });
});
