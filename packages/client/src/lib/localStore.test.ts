import { afterEach, describe, expect, it } from "vitest";
import { localStore } from "./localStore.js";

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original);
  else delete (globalThis as { localStorage?: Storage }).localStorage;
});

describe("localStore", () => {
  it("is null when the getter itself throws, as it does under a blocking cookie policy", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    expect(localStore()).toBeNull();
  });

  it("reads the global on every call, so a per-test stub is seen", () => {
    const stub = { getItem: () => "x" } as unknown as Storage;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: stub });
    expect(localStore()).toBe(stub);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
    expect(localStore()).toBeNull();
  });
});
