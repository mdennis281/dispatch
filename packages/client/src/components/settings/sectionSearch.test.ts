import { describe, expect, it } from "vitest";
import { matchSections } from "./sectionSearch.js";

const sections = [
  { id: "updates", label: "Updates", blurb: "Channel, version, and installing", keywords: "stable unstable prerelease" },
  { id: "authored", label: "Skills & personas", blurb: "Global skills, personas, instructions" },
  { id: "chat", label: "Chat", blurb: "What a new chat starts as", keywords: "model effort persona default" },
];

describe("matchSections", () => {
  it("returns everything for a blank query", () => {
    expect(matchSections(sections, "  ")).toBe(sections);
  });

  it("matches label, blurb and keywords, case-insensitively", () => {
    expect(matchSections(sections, "PRERELEASE").map((s) => s.id)).toEqual(["updates"]);
    expect(matchSections(sections, "channel").map((s) => s.id)).toEqual(["updates"]);
  });

  it("floats a label hit ahead of a keyword-only one", () => {
    expect(matchSections(sections, "persona").map((s) => s.id)).toEqual(["authored", "chat"]);
  });

  it("requires every term", () => {
    expect(matchSections(sections, "skills chat")).toEqual([]);
  });

  it("does not subsequence-match scattered letters", () => {
    expect(matchSections(sections, "skl")).toEqual([]);
  });
});
