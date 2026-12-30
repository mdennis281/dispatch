import { describe, expect, it } from "vitest";
import { escapeOutcome } from "./leaveOnEscape.js";

const bare = { handled: false, dialogOpen: false, inField: false };

describe("escapeOutcome", () => {
  it("leaves when nothing on the page wants the key", () => {
    expect(escapeOutcome(bare)).toBe("leave");
  });

  it("belongs to a dialog or whatever handled it first", () => {
    expect(escapeOutcome({ ...bare, dialogOpen: true })).toBe("ignore");
    expect(escapeOutcome({ ...bare, handled: true, inField: true })).toBe("ignore");
  });

  it("leaves the field before the page, so a half-typed form survives one press", () => {
    expect(escapeOutcome({ ...bare, inField: true })).toBe("blur");
  });
});
