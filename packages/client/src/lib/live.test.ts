import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the shell starts beside the socket, and none of it is about the session.
vi.mock("../plugins/start.js", () => ({ startClientPlugins: () => {} }));
vi.mock("./ttsFeeder.js", () => ({ startTtsFeeder: () => {} }));
vi.mock("../stores/liveData.js", async (original) => ({ ...(await original<object>()), startLiveData: () => {} }));

/** Only what this needs of a socket: opened, greeted, and closed by the server with a code. */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  constructor(public url: string) { FakeSocket.all.push(this); }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(): void {}
  close(): void { this.readyState = 3; }
  private emit(type: string, ev: unknown): void { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
  greet(): void {
    this.readyState = FakeSocket.OPEN;
    this.emit("open", {});
    this.emit("message", { data: JSON.stringify({ type: "hello", serverTime: 1 }) });
  }
  serverCloses(code: number, reason: string): void {
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: true });
  }
}

const owner = { id: "u1", username: "owner", displayName: "Owner", role: "owner", owner: true, disabled: false,
  createdAt: 1, hasPassword: true, passkeyCount: 0, totpEnabled: false };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** The server's side of it: whether this browser still has a session, and what stands in front. */
let session: boolean;
let refreshAnswer: (() => Response) | null;
let calls: string[];

async function startedTab() {
  const { useAuth } = await import("../stores/auth.js");
  const { useConnection } = await import("../stores/connection.js");
  const { startLiveApp } = await import("./live.js");
  useAuth.setState({ ready: true, accessToken: "a0", user: owner as never,
    status: { enabled: true, configured: true, firstRunDismissed: true, user: owner } as never });
  startLiveApp({ shell: true });
  await vi.advanceTimersByTimeAsync(0);
  FakeSocket.all.at(-1)!.greet();
  expect(useConnection.getState().state).toBe("open");
  calls = [];
  return { useAuth, useConnection, sockets: () => FakeSocket.all.length };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  FakeSocket.all = [];
  session = true;
  refreshAnswer = null;
  calls = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("location", Object.assign(new URL("https://dispatch.test/"), { reload: vi.fn() }));
  vi.stubGlobal("sessionStorage", undefined);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    if (path === "/api/auth/refresh") {
      if (refreshAnswer) return refreshAnswer();
      return session ? json(200, { accessToken: "a1", expiresIn: 600, user: owner })
        : json(401, { error: "Session revoked.", signedOut: true });
    }
    if (path === "/api/auth/ws-ticket") return session ? json(200, { ticket: "t" }) : json(401, { error: "Authentication required." });
    return json(200, []);
  }));
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a tab whose session ends while it is open", () => {
  it("asks once, shows the sign-in form and leaves the server alone", async () => {
    const { useAuth, useConnection, sockets } = await startedTab();
    session = false;
    FakeSocket.all.at(-1)!.serverCloses(4401, "session revoked");
    await vi.advanceTimersByTimeAsync(1_000);

    // What AuthGate draws the form on, and what takes the connecting screen off it.
    expect(useAuth.getState()).toMatchObject({ user: null, accessToken: null, status: { enabled: true } });
    expect(useConnection.getState().liveStarted).toBe(false);
    expect(calls.filter((path) => path === "/api/auth/refresh")).toHaveLength(1);

    const before = { calls: calls.length, sockets: sockets() };
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect({ calls: calls.length, sockets: sockets() }).toEqual(before);
  });

  it("is connected again as soon as somebody signs in, with no reload", async () => {
    const { useAuth, useConnection, sockets } = await startedTab();
    session = false;
    FakeSocket.all.at(-1)!.serverCloses(4401, "session revoked");
    await vi.advanceTimersByTimeAsync(60_000);
    const before = sockets();

    session = true;
    useAuth.getState().applySession({ accessToken: "a2", expiresIn: 600, user: owner } as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(before + 1);
    expect(useConnection.getState().liveStarted).toBe(true);
    // A minute at the form is not a minute of failing to connect: the
    // connecting screen has its grace period again.
    expect(Date.now() - useConnection.getState().downSince!).toBeLessThan(1_000);
    FakeSocket.all.at(-1)!.greet();
    expect(useConnection.getState().state).toBe("open");
  });
});

describe("a tab that cannot get an answer about its session", () => {
  it.each([
    ["the proxy's own 401 page", () => new Response("<html>401</html>", { status: 401 })],
    ["the proxy's own 403 page", () => new Response("<html>403</html>", { status: 403 })],
    ["the proxy's 503 while the server restarts", () => new Response("<html>503</html>", { status: 503 })],
    ["another tab refreshing at the same moment", () => json(409, { error: "Session refreshed concurrently." })],
    ["too many attempts", () => json(429, { error: "Too many attempts." })],
    ["nothing at all", () => { throw new TypeError("Failed to fetch"); }],
  ])("keeps the user and keeps trying: %s", async (_what, answer) => {
    const { useAuth, useConnection, sockets } = await startedTab();
    const before = sockets();
    session = false;
    refreshAnswer = answer;
    FakeSocket.all.at(-1)!.serverCloses(1006, "");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(useAuth.getState().user).toMatchObject({ id: "u1" });
    expect(useConnection.getState().liveStarted).toBe(true);
    expect(useConnection.getState().nextRetryAt).toBeDefined();

    session = true;
    refreshAnswer = null;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sockets()).toBeGreaterThan(before);
  });
});
