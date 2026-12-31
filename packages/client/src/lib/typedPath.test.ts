import { describe, expect, it } from "vitest";
import { cleanTypedPath } from "./typedPath.js";

describe("cleanTypedPath", () => {
  it("drops the quotes Windows' Copy as path adds", () => {
    expect(cleanTypedPath('"C:\\code\\my app"', null)).toBe("C:\\code\\my app");
  });

  it("leaves a quote that is still open, and spaces mid-typing, alone", () => {
    expect(cleanTypedPath('"C:\\code', null)).toBe('"C:\\code');
    expect(cleanTypedPath("C:/my ", null)).toBe("C:/my ");
  });

  it("expands ~ once the home folder is known", () => {
    expect(cleanTypedPath("~/code", "C:/Users/me")).toBe("C:/Users/me/code");
    expect(cleanTypedPath("~/code", null)).toBe("~/code");
    expect(cleanTypedPath("~backup", "/home/me")).toBe("~backup");
  });
});
