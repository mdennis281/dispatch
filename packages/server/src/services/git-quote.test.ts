import { describe, it, expect } from "vitest";
import { unquotePath } from "./git-quote.js";
import { parseNumstat, splitPatch } from "./worktree.js";

describe("unquotePath", () => {
  it("decodes git's C-style quoting, octal bytes included", () => {
    expect(unquotePath('"caf\\303\\251.ts"')).toBe("café.ts");
    expect(unquotePath('"a\\tb.md"')).toBe("a\tb.md");
    expect(unquotePath('"q\\"uote.txt"')).toBe('q"uote.txt');
  });

  it("passes an unquoted path through", () => {
    expect(unquotePath("plain.ts")).toBe("plain.ts");
  });

  // `core.quotePath=false` quotes for the tab but leaves `é` raw; pushed as a
  // single UTF-16 code unit it decoded to U+FFFD.
  it("keeps raw non-ASCII inside a quoted path", () => {
    expect(unquotePath('"café\\t.md"')).toBe("café\t.md");
    expect(unquotePath('"😀\\n.md"')).toBe("😀\n.md");
  });
});

// The worktree diff parsers had their own decoder that ran the token through
// JSON.parse, which throws on `\303` and fell back to the raw escapes.
describe("worktree diff parsers decode git's quoting", () => {
  it("parseNumstat names a non-ASCII file by its real name", () => {
    expect(parseNumstat('1\t2\t"caf\\303\\251.ts"\n')).toEqual([
      { additions: 1, deletions: 2, binary: false, path: "café.ts", oldPath: undefined },
    ]);
  });

  it("splitPatch keys a non-ASCII file by its real name", () => {
    const patch = [
      'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
      "index 1111111..2222222 100644",
      '--- "a/caf\\303\\251.ts"',
      '+++ "b/caf\\303\\251.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect([...splitPatch(patch).keys()]).toEqual(["café.ts"]);
  });

  it("still drops the tab git appends to a spaced ---/+++ name", () => {
    const patch = [
      "diff --git a/my file.ts b/my file.ts",
      "--- a/my file.ts\t",
      "+++ b/my file.ts\t",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect([...splitPatch(patch).keys()]).toEqual(["my file.ts"]);
  });
});
