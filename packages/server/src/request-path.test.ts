import { describe, expect, it } from "vitest";
import { canonicalRequestPath } from "./request-path.js";

describe("canonicalRequestPath", () => {
  it("decodes escapes of unreserved characters, the obfuscation the router undoes", () => {
    expect(canonicalRequestPath("/api/%73ecrets")).toBe("/api/secrets");
    expect(canonicalRequestPath("/%61pi/projects?x=%73")).toBe("/api/projects");
    expect(canonicalRequestPath("/api/%2d%2E%5F%7e")).toBe("/api/-._~");
  });

  it("leaves reserved escapes alone, so no segment boundary or new escape can appear", () => {
    expect(canonicalRequestPath("/api%2Fsecrets")).toBe("/api%2Fsecrets");
    expect(canonicalRequestPath("/api/%253F")).toBe("/api/%253F");
    expect(canonicalRequestPath("/api/a%20b")).toBe("/api/a%20b");
  });
});
