import { describe, expect, it } from "vitest";
import type { ImageRef } from "@dispatch/shared";
import { fileTypeLabel, filenameOf, isFileRef } from "./attachmentRefs.js";

const ref = (over: Partial<ImageRef>): ImageRef => ({ id: "a1", path: "chats/c1/assets/a1.png", ...over });

describe("filenameOf", () => {
  it("takes the last segment of either kind of path", () => {
    expect(filenameOf(ref({ path: "chats/c1/assets/a1.png" }))).toBe("a1.png");
    expect(filenameOf(ref({ path: "C:\\data\\assets\\b2.pdf" }))).toBe("b2.pdf");
  });
});

describe("isFileRef", () => {
  it("counts a ref with no type as an image: refs older than file uploads have none", () => {
    expect(isFileRef(ref({}))).toBe(false);
    expect(isFileRef(ref({ mimeType: "image/png" }))).toBe(false);
  });

  it("counts everything else as a file", () => {
    expect(isFileRef(ref({ mimeType: "application/pdf" }))).toBe(true);
    expect(isFileRef(ref({ mimeType: "text/markdown" }))).toBe(true);
  });
});

describe("fileTypeLabel", () => {
  it("prefers the name the user gave over the stored one", () => {
    expect(fileTypeLabel(ref({ alt: "notes.md", path: "x/a1.bin" }))).toBe("MD");
    expect(fileTypeLabel(ref({ path: "x/report.final.pdf" }))).toBe("PDF");
  });

  it("does not read a dotfile's name as an extension", () => {
    expect(fileTypeLabel(ref({ alt: ".gitignore" }))).toBe("file");
    expect(fileTypeLabel(ref({ alt: "Makefile" }))).toBe("file");
  });
});
