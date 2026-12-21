import { afterEach, describe, expect, it, vi } from "vitest";
import { watchSocketIdentity } from "./socket-identity.js";
import type { RequestIdentity } from "../services/auth.js";

afterEach(() => { vi.useRealTimers(); });

const identity = { kind: "user", sessionId: "s1" } as RequestIdentity;

function fakeAuth(valid: () => Promise<boolean>) {
  const listeners = new Set<(id: string) => void>();
  return {
    auth: {
      onSessionRevoked: (l: (id: string) => void) => { listeners.add(l); return () => listeners.delete(l); },
      identityStillValid: vi.fn(valid),
      enabled: vi.fn(async () => true),
    },
    revoke: (id: string) => listeners.forEach((l) => l(id)),
  };
}

describe("watchSocketIdentity", () => {
  it("closes 4401 on the first poll that finds the identity changed — a role change included", async () => {
    vi.useFakeTimers();
    let valid = true;
    const { auth } = fakeAuth(async () => valid);
    const close = vi.fn();
    const stop = watchSocketIdentity(auth as never, identity, close, 100);
    await vi.advanceTimersByTimeAsync(250);
    expect(close).not.toHaveBeenCalled();
    valid = false; // e.g. the owner demoted this member to viewer
    await vi.advanceTimersByTimeAsync(100);
    expect(close).toHaveBeenCalledWith(4401, "authentication changed");
    stop();
  });

  it("closes on revocation of THIS session only, and tolerates transient read failures", async () => {
    vi.useFakeTimers();
    const { auth, revoke } = fakeAuth(async () => { throw new Error("EBUSY"); });
    const close = vi.fn();
    const stop = watchSocketIdentity(auth as never, identity, close, 100);
    revoke("someone-else");
    await vi.advanceTimersByTimeAsync(250);
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(close).toHaveBeenCalledWith(1011, "identity check failed");
    revoke("s1");
    expect(close).toHaveBeenCalledWith(4401, "session revoked");
    stop();
  });

  it("closes an auth-off socket once sign-in is turned on", async () => {
    vi.useFakeTimers();
    const { auth } = fakeAuth(async () => true);
    const close = vi.fn();
    const stop = watchSocketIdentity(auth as never, undefined, close, 100);
    await vi.advanceTimersByTimeAsync(100);
    expect(close).toHaveBeenCalledWith(4401, "authentication changed");
    stop();
  });
});
