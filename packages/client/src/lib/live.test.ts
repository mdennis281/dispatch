import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
let signInOn: boolean;
let refreshAnswer: (() => Response) | null;
let calls: string[];

async function startedTab(enabled = true) {
  const { useAuth } = await import("../stores/auth.js");
  const { useConnection } = await import("../stores/connection.js");
  const { startLiveApp } = await import("./live.js");
  const user = enabled ? owner : null;
  useAuth.setState({ ready: true, accessToken: enabled ? "a0" : null, user: user as never,
    status: { enabled, configured: enabled, firstRunDismissed: true, user } as never });
  startLiveApp({ shell: true });
  await vi.advanceTimersByTimeAsync(0);
  FakeSocket.all.at(-1)!.greet();
  expect(useConnection.getState().state).toBe("open");
  calls = [];
  return { useAuth, useConnection, sockets: () => FakeSocket.all.length };
}

// Loading these for the first time transforms the store graph behind them, which
// took over 5s on a loaded CI runner and failed a release on the first test's
// timeout (#824). Each test still gets fresh copies: `resetModules` drops the
// evaluated modules and keeps the transformed code, which is the slow part.
beforeAll(async () => {
  await Promise.all([import("../stores/auth.js"), import("../stores/connection.js"), import("./live.js")]);
}, 60_000);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  FakeSocket.all = [];
  session = true;
  signInOn = true;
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
    if (path === "/api/auth/status") return json(200, { enabled: signInOn, configured: signInOn, firstRunDismissed: true, user: null });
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

describe("somebody else signing in where a session ended", () => {
  it.each([
    ["the form, or the service worker passing on another tab's", async (auth: typeof import("../stores/auth.js")) => {
      auth.useAuth.getState().applySession({ accessToken: "b1", expiresIn: 600, user: { ...owner, id: "u2" } } as never);
    }],
    ["this tab asking again and finding their cookie", async (auth: typeof import("../stores/auth.js")) => {
      await vi.advanceTimersByTimeAsync(31_000);
      refreshAnswer = () => json(200, { accessToken: "b1", expiresIn: 600, user: { ...owner, id: "u2" } });
      await auth.sessionFetch("/api/auth/ws-ticket", { method: "POST" });
    }],
  ])("gets a fresh page, not the last person's chats and unsent messages: %s", async (_how, signIn) => {
    const { useAuth, sockets } = await startedTab();
    session = false;
    FakeSocket.all.at(-1)!.serverCloses(4401, "session revoked");
    await vi.advanceTimersByTimeAsync(1_000);
    const before = sockets();
    await signIn(await import("../stores/auth.js"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(useAuth.getState().user).toBeNull(); // the form stays up until the page is gone
    expect(sockets()).toBe(before);
  });
});

describe("a tab that slept through it", () => {
  it("gets a fresh page when the cookie is somebody else's by now", async () => {
    // It never heard that its own session ended: the first thing it learns is
    // that a refresh works, for another account.
    const { sockets } = await startedTab();
    const before = sockets();
    session = false;
    refreshAnswer = () => json(200, { accessToken: "b1", expiresIn: 600, user: { ...owner, id: "u2" } });
    FakeSocket.all.at(-1)!.serverCloses(4401, "session revoked");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(location.reload).toHaveBeenCalledTimes(1);
    expect(sockets()).toBe(before);
  });

  it("carries on without asking for a password when sign-in was turned off", async () => {
    // Which ends every session as well, so the refresh is refused the same way.
    const { useAuth, useConnection, sockets } = await startedTab();
    const before = sockets();
    session = false;
    signInOn = false;
    FakeSocket.all.at(-1)!.serverCloses(4401, "authentication changed");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(useAuth.getState()).toMatchObject({ user: null, accessToken: null, ended: null, status: { enabled: false } });
    expect(useConnection.getState().liveStarted).toBe(true);
    expect(sockets()).toBe(before + 1);
    expect(FakeSocket.all.at(-1)!.url).not.toContain("ticket");
  });
});

describe("a tab whose person signed in on a form nobody needed any more", () => {
  it("stops waiting for a ticket once the connecting screen asks", async () => {
    // The sign-in works, and so does every refresh. Only the ticket never comes.
    const { recheckSignIn } = await import("./live.js");
    const { useAuth, sockets } = await startedTab();
    const before = sockets();
    signInOn = false;
    session = false;
    refreshAnswer = () => json(200, { accessToken: "a1", expiresIn: 600, user: owner });
    FakeSocket.all.at(-1)!.serverCloses(1006, "");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets()).toBe(before);
    await recheckSignIn();
    await vi.advanceTimersByTimeAsync(0);
    expect(useAuth.getState().status).toMatchObject({ enabled: false });
    expect(sockets()).toBe(before + 1);
  });
});

describe("a tab opened with sign-in off", () => {
  it("goes to the form once sign-in has been turned on somewhere else", async () => {
    // It has no reason to ask for a ticket or a token, so every upgrade is
    // refused, and nothing it does would ever tell it why.
    const { recheckSignIn } = await import("./live.js");
    const { useAuth, useConnection, sockets } = await startedTab(false);
    session = false;
    FakeSocket.all.at(-1)!.serverCloses(4401, "authentication changed");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(useConnection.getState().liveStarted).toBe(true);

    await recheckSignIn(); // what the connecting screen does while it is up
    expect(useAuth.getState()).toMatchObject({ user: null, status: { enabled: true } });
    expect(useConnection.getState().liveStarted).toBe(false);
    const before = sockets();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets()).toBe(before);
  });

  it("is left to its own retries while sign-in is still off", async () => {
    signInOn = false;
    const { recheckSignIn } = await import("./live.js");
    const { useConnection, sockets } = await startedTab(false);
    FakeSocket.all.at(-1)!.serverCloses(1006, "");
    const { nextRetryAt } = useConnection.getState();
    const before = sockets();
    await recheckSignIn();
    expect(sockets()).toBe(before);
    expect(useConnection.getState()).toMatchObject({ liveStarted: true, nextRetryAt });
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
    // Not `nextRetryAt`: it is unset while an attempt runs, and one answered 409
    // runs for 2.75 s. With the jitter in the backoff, the minute above ended
    // inside an attempt about one time in five, and failed the release (#802).
    // The longest wait plus that attempt is under 13 s, wherever we are in it.
    const tickets = () => calls.filter((path) => path === "/api/auth/ws-ticket").length;
    const asked = tickets();
    await vi.advanceTimersByTimeAsync(13_000);
    expect(tickets()).toBeGreaterThan(asked);

    session = true;
    refreshAnswer = null;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(sockets()).toBeGreaterThan(before);
  });
});
