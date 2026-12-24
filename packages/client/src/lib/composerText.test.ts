/**
 * `richPasteToText` itself needs a DOM, which this suite does not have. Its link rule is
 * tested here; the rest is covered by the "pasted text" scenario in e2e/composer.
 */
import { describe, expect, it } from "vitest";
import { pastedLinkText, pathsText, spokenText, textToContent } from "./composerText.js";

describe("textToContent", () => {
  it("turns newlines into hard breaks and keeps blank lines", () => {
    expect(textToContent("a\n\nb")).toEqual([
      { type: "text", text: "a" },
      { type: "hardBreak" },
      { type: "hardBreak" },
      { type: "text", text: "b" },
    ]);
  });

  it("is empty for empty text: ProseMirror throws on an empty text node", () => {
    expect(textToContent("")).toEqual([]);
  });

  it("leaves markup alone", () => {
    expect(textToContent("<b>&amp;</b>")).toEqual([{ type: "text", text: "<b>&amp;</b>" }]);
  });
});

describe("spokenText", () => {
  it("adds a leading space only when the text before does not end in one", () => {
    expect(spokenText("hello", "world")).toBe(" world ");
    expect(spokenText("hello ", "world")).toBe("world ");
    expect(spokenText("hello\n", "world")).toBe("world ");
    expect(spokenText("", "world")).toBe("world ");
  });
});

describe("pathsText", () => {
  it("puts one path per line and leaves the cursor clear of the last", () => {
    expect(pathsText(["C:\\a.ts", "C:\\b.ts"])).toBe("C:\\a.ts\nC:\\b.ts ");
  });
});

describe("pastedLinkText", () => {
  it("writes markdown when the label says something the URL does not", () => {
    expect(pastedLinkText("https://example.com", "Example")).toBe("[Example](https://example.com)");
    expect(pastedLinkText("mailto:a@example.com", "Ask A")).toBe("[Ask A](mailto:a@example.com)");
  });

  it("keeps a bare link bare", () => {
    expect(pastedLinkText("https://example.com", "https://example.com")).toBe("https://example.com");
    expect(pastedLinkText("https://example.com", "")).toBe("https://example.com");
  });

  it("does not make a markdown link of a scheme the reader could not follow", () => {
    expect(pastedLinkText("/docs", "Docs")).toBe("/docs");
    expect(pastedLinkText("", "Docs")).toBe("Docs");
  });
});
