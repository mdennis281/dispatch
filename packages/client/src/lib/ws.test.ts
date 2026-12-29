import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WsClient } from "./ws.js";
import { useAuth } from "../stores/auth.js";
import { useConnection } from "../stores/connection.js";
import { usePendingSends } from "../stores/pendingSends.js";

/**
 * A WebSocket that behaves like the real one in the way that matters here:
 * `close()` does NOT synchronously fire the close event.
 *
 * That asymmetry is the whole reason these tests exist. Code that tears a socket
 * down and assumes the event will arrive to finish the job is code that leaves
 * the store describing a connection that is already gone — which is exactly the
 * defect `WsClient.close()` had.
 */
class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;

  readyState = 0;
  sent: string[] = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  private pendingClose: { code: number; reason: string; wasClean: boolean } | null = null;

  constructor(public url: string) {
    FakeSocket.last = this;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  send(frame: string): void {
    this.sent.push(frame);
  }

  close(): void {
    this.readyState = FakeSocket.CLOSING;
    this.pendingClose ??= { code: 1006, reason: "", wasClean: false };
  }

  private emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  /* ---- test drivers ---- */

  fireOpen(): void {
    this.readyState = FakeSocket.OPEN;
    this.emit("open", {});
  }

  fireMessage(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }

  /** Deliver the close event the browser would have delivered asynchronously. */
  flushClose(): void {
    const info = this.pendingClose ?? { code: 1006, reason: "", wasClean: false };
    this.pendingClose = null;
    this.readyState = FakeSocket.CLOSED;
    this.emit("close", info);
  }
}

const globals = globalThis as unknown as Record<string, unknown>;
let savedWebSocket: unknown;
let savedLocation: unknown;
let savedSessionStorage: unknown;

function resetStore(): void {
  useConnection.setState({
    state: "connecting",
    attempts: 0,
    downSince: Date.now(),
    nextRetryAt: undefined,
    lastClose: undefined,
    serverVersion: undefined,
    badFrames: 0,
    badFrameTypes: [],
    probe: undefined,
    online: true,
    mockSeeded: false,
    liveStarted: true,
    stopped: false,
    stoppedReason: undefined,
  });
}

/** A client with an OPEN socket that has completed the handshake. */
function connected(): { client: WsClient; socket: FakeSocket } {
  const client = new WsClient();
  client.connect();
  const socket = FakeSocket.last!;
  socket.fireOpen();
  socket.fireMessage({ type: "hello", serverTime: 1 });
  return { client, socket };
}

beforeEach(() => {
  savedWebSocket = globals.WebSocket;
  savedLocation = globals.location;
  savedSessionStorage = globals.sessionStorage;
  globals.WebSocket = FakeSocket;
  globals.location = { protocol: "http:", host: "dispatch.test" };
  // Node 25 has a real one and Node 24 has none. With one, a `hello` from a newer
  // server reloads the tab, and this `location` has no `reload`: every test
  // passed, but the unhandled rejection made vitest exit 1 on Node 25 only.
  globals.sessionStorage = undefined;
  FakeSocket.last = null;
  resetStore();
});

afterEach(() => {
  globals.WebSocket = savedWebSocket;
  globals.location = savedLocation;
  globals.sessionStorage = savedSessionStorage;
});

describe("WsClient — handshake", () => {
  it("only counts as connected once `hello` lands, not when the socket opens", () => {
    const client = new WsClient();
    client.connect();
    const socket = FakeSocket.last!;

    socket.fireOpen();
    // Open is not connected: a proxy that completes the upgrade and then buffers
    // leaves exactly this state, and `downSince` staying set is what lets the
    // connecting screen report it.
    expect(useConnection.getState().downSince).toBeDefined();

    socket.fireMessage({ type: "hello", serverTime: 42, version: "2026.08.20.00001" });
    const after = useConnection.getState();
    expect(after.state).toBe("open");
    expect(after.downSince).toBeUndefined();
    expect(after.serverVersion).toBe("2026.08.20.00001");
    client.close();
  });
});

describe("WsClient — close()", () => {
  it("records the close instead of swallowing it", () => {
    // Regression: `close()` used to null `this.socket` before calling
    // `socket.close()`. The close event then failed the stale-socket guard in
    // `handleClose` and was ignored, so the store went on reporting `open` for a
    // connection that had deliberately been torn down.
    const { client } = connected();
    expect(useConnection.getState().state).toBe("open");

    client.close();

    const after = useConnection.getState();
    expect(after.state).toBe("closed");
    expect(after.lastClose?.code).toBe(1000);
    expect(after.lastClose?.wasClean).toBe(true);
  });

  it("stands the diagnosis down, because a teardown is not a fault", () => {
    const { client } = connected();
    client.close();
    expect(useConnection.getState().liveStarted).toBe(false);
  });

  it("is idempotent when the socket's own close event arrives afterwards", () => {
    const { client, socket } = connected();
    client.close();
    const recorded = useConnection.getState().lastClose;

    socket.flushClose();

    // The late event must not overwrite the deliberate close with a bare 1006,
    // nor arm a retry for a client that was explicitly shut down.
    expect(useConnection.getState().lastClose).toBe(recorded);
    expect(useConnection.getState().nextRetryAt).toBeUndefined();
  });

  it("stops reconnecting for good", () => {
    const { client } = connected();
    client.close();
    FakeSocket.last = null;
    client.connect();
    expect(FakeSocket.last).toBeNull();
  });
});

describe("WsClient — frames", () => {
  it("counts frames that fail the schema rather than dropping them silently", () => {
    // Silently discarding these is what turns a build mismatch into "the app
    // froze with a green dot" — the failure with no symptom at all.
    const { client, socket } = connected();
    socket.fireMessage({ type: "chat-status", chatId: "c1" }); // missing `status`
    socket.fireMessage({ type: "not-a-real-event" });
    socket.fireMessage("}{ not json");

    const after = useConnection.getState();
    expect(after.badFrames).toBe(3);
    expect(after.badFrameTypes).toContain("chat-status");
    expect(after.badFrameTypes).toContain("not-a-real-event");
    client.close();
  });

  it("clears the bad-frame tally on a fresh handshake", () => {
    // A new pairing may well agree where the old one didn't; carrying the count
    // across would keep reporting a mismatch a restart has already fixed.
    const { client, socket } = connected();
    socket.fireMessage({ type: "not-a-real-event" });
    expect(useConnection.getState().badFrames).toBe(1);

    socket.fireMessage({ type: "hello", serverTime: 2 });
    expect(useConnection.getState().badFrames).toBe(0);
    client.close();
  });
});

describe("WsClient — heartbeat", () => {
  it("sends a ping and treats the matching pong as proof of life", () => {
    const { client, socket } = connected();
    client.retryNow(); // an open socket is probed rather than torn down

    const ping = socket.sent.map((f) => JSON.parse(f)).find((f) => f.type === "ping");
    expect(ping).toBeDefined();
    expect(useConnection.getState().state).toBe("open");

    socket.fireMessage({ type: "pong", nonce: ping.nonce });
    // A pong is consumed by the client and must not reach the reducer or the
    // store — it is about this socket's liveness, nothing else.
    expect(useConnection.getState().state).toBe("open");
    expect(useConnection.getState().badFrames).toBe(0);
    client.close();
  });
});

describe("WsClient — coming back to the page", () => {
  const MINUTE = 60_000;
  let hidden: boolean;
  let onVisibility: () => void;
  let client: WsClient;
  const saved = { window: globals.window, document: globals.document };

  const setHidden = (next: boolean) => {
    hidden = next;
    onVisibility();
  };
  const frames = (socket: FakeSocket, type: string) =>
    socket.sent.map((f) => JSON.parse(f) as Record<string, unknown>).filter((f) => f.type === type);
  const shakeHands = (socket: FakeSocket) => {
    socket.fireOpen();
    socket.fireMessage({ type: "hello", serverTime: 2 });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    globals.window = { addEventListener: () => {} };
    globals.document = {
      get hidden() { return hidden; },
      addEventListener: (_type: string, fn: () => void) => { onVisibility = fn; },
    };
    resetStore();
    useConnection.setState({ returnedAt: undefined });
  });
  afterEach(() => {
    client.close();
    vi.useRealTimers();
    globals.window = saved.window;
    globals.document = saved.document;
  });

  it("replaces the socket at once when the page slept, and says so on the next one", () => {
    const first = connected();
    client = first.client;
    setHidden(true);
    // Suspended: the clock moves and no timer runs.
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    setHidden(false);

    const next = FakeSocket.last!;
    expect(next).not.toBe(first.socket);
    expect(frames(first.socket, "ping")).toHaveLength(0);
    expect(useConnection.getState().returnedAt).toBe(Date.now());

    vi.setSystemTime(Date.now() + 700);
    shakeHands(next);
    expect(frames(next, "connection-lost")).toEqual([{
      type: "connection-lost", cause: "suspended", code: 1006, page: "returned",
      upMs: 5 * MINUTE, quietMs: 5 * MINUTE, downMs: 700, attempts: 1,
    }]);
    expect(useConnection.getState().returnedAt).toBeUndefined();
  });

  it("only asks a socket that was heard from lately, and keeps it when it answers", () => {
    const first = connected();
    client = first.client;
    setHidden(true);
    vi.setSystemTime(Date.now() + 20_000);
    setHidden(false);

    const [ping] = frames(first.socket, "ping");
    expect(ping).toBeDefined();
    first.socket.fireMessage({ type: "pong", nonce: ping!.nonce });
    vi.advanceTimersByTime(6_000);
    expect(FakeSocket.last).toBe(first.socket);
  });

  it("keeps a background tab's socket whose heartbeat the browser slowed to once a minute", () => {
    const first = connected();
    client = first.client;
    setHidden(true);
    vi.setSystemTime(Date.now() + 65_000);
    setHidden(false);
    expect(FakeSocket.last).toBe(first.socket);
  });

  it("notices on the next heartbeat when the machine slept with the page in front", () => {
    const first = connected();
    client = first.client;
    vi.setSystemTime(Date.now() + 10 * MINUTE);
    vi.advanceTimersByTime(25_000);
    expect(FakeSocket.last).not.toBe(first.socket);
    expect(useConnection.getState().returnedAt).toBeDefined();
  });

  it("does not count a return to a page the connecting screen already covered", () => {
    const first = connected();
    client = first.client;
    first.socket.flushClose();
    vi.setSystemTime(Date.now() + 3_000);
    setHidden(true);
    vi.setSystemTime(Date.now() + 1_000);
    setHidden(false);
    expect(useConnection.getState().returnedAt).toBeUndefined();
  });

  it("counts every return while the screen has not been up, however long the outage", () => {
    const first = connected();
    client = first.client;
    useConnection.setState({ hydrated: true });
    setHidden(true);
    first.socket.flushClose();
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    setHidden(false);
    // Away again before the reconnect is through.
    vi.setSystemTime(Date.now() + 3_000);
    setHidden(true);
    vi.setSystemTime(Date.now() + 30_000);
    setHidden(false);
    expect(useConnection.getState().returnedAt).toBe(Date.now());
    useConnection.setState({ hydrated: false });
  });

  it("reports the loss of a socket that was replaced while closing", () => {
    const first = connected();
    client = first.client;
    vi.setSystemTime(Date.now() + 4_000);
    first.socket.close();
    client.send({ type: "subscribe", chatId: "c" });
    first.socket.flushClose();
    vi.setSystemTime(Date.now() + 500);
    shakeHands(FakeSocket.last!);
    expect(frames(FakeSocket.last!, "connection-lost")).toMatchObject([{ cause: "closed", upMs: 4_000, downMs: 500 }]);
  });

  it("replaces an attempt that slept with the page, and leaves a recent one alone", () => {
    client = new WsClient();
    client.connect();
    const dialled = FakeSocket.last!;
    setHidden(true);
    vi.setSystemTime(Date.now() + 5_000);
    setHidden(false);
    expect(FakeSocket.last).toBe(dialled);
    setHidden(true);
    vi.setSystemTime(Date.now() + MINUTE);
    setHidden(false);
    expect(FakeSocket.last).not.toBe(dialled);
  });

  it("counts an attempt's time from the socket, not from the ticket before it", async () => {
    const auth = useAuth.getState().status;
    let ticketArrives!: () => void;
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise((resolve) => {
      ticketArrives = () => resolve(new Response(JSON.stringify({ ticket: "t" }), { status: 200 }));
    }));
    try {
      useAuth.setState({ status: { ...auth, enabled: true } as typeof auth });
      client = new WsClient();
      client.connect();
      await vi.advanceTimersByTimeAsync(8_000);
      ticketArrives();
      await vi.advanceTimersByTimeAsync(0);
      const dialled = FakeSocket.last!;
      expect(dialled).not.toBeNull();
      setHidden(true);
      vi.setSystemTime(Date.now() + 5_000);
      setHidden(false);
      expect(FakeSocket.last).toBe(dialled);
      expect(useConnection.getState().lastClose).toBeUndefined();
    } finally {
      useAuth.setState({ status: auth });
      fetched.mockRestore();
    }
  });

  it("waits for the close event of a socket that is closing, which has the reason", () => {
    const first = connected();
    client = first.client;
    vi.setSystemTime(Date.now() + 60_000);
    first.socket.readyState = FakeSocket.CLOSING;
    setHidden(true);
    setHidden(false);
    expect(FakeSocket.last).toBe(first.socket);
    expect(useConnection.getState().lastClose).toBeUndefined();
  });

  it("reports a missed pong in a page that was in front all along", () => {
    const first = connected();
    client = first.client;
    vi.advanceTimersByTime(25_000 + 10_000);
    vi.advanceTimersByTime(1_000);
    shakeHands(FakeSocket.last!);
    expect(frames(FakeSocket.last!, "connection-lost")).toMatchObject([{ cause: "no-pong", page: "visible", quietMs: 35_000 }]);
  });

  it("reports nothing after a close of our own", () => {
    const first = connected();
    client = first.client;
    client.close();
    client.reopen();
    shakeHands(FakeSocket.last!);
    expect(frames(FakeSocket.last!, "connection-lost")).toHaveLength(0);
  });
});

describe("WsClient — pending sends", () => {
  it("fails a send whose socket was replaced while CLOSING, whose close event is then ignored", () => {
    usePendingSends.setState({ byChat: {}, restore: null });
    const { client, socket: a } = connected();
    const add = (clientId: string) =>
      usePendingSends.getState().add({ clientId, chatId: "c", text: clientId, ts: 0, state: "sending" });

    add("g1");
    const epoch = client.send({ type: "send-message", chatId: "c", text: "g1", clientId: "g1" });
    expect(epoch).toBeDefined();
    usePendingSends.getState().sentOn("c", "g1", epoch!);

    // A errors and starts closing; a second Send in that window queues and
    // opens socket B before A's close event arrives.
    a.close();
    add("g2");
    expect(client.send({ type: "send-message", chatId: "c", text: "g2", clientId: "g2" })).toBeUndefined();
    const b = FakeSocket.last!;
    expect(b).not.toBe(a);
    a.flushClose(); // stale: ignored by handleClose
    b.fireOpen();

    const byId = Object.fromEntries((usePendingSends.getState().byChat.c ?? []).map((g) => [g.clientId, g]));
    expect(byId.g1?.state).toBe("failed");
    // The queued one went out on B and is still legitimately in flight.
    expect(byId.g2?.state).toBe("sending");
    expect(byId.g2?.epoch).toBeDefined();
    client.close();
  });
});
