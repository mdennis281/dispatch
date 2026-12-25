/**
 * BrowserPreviewService against a FAKE CDP endpoint — a real HTTP `/json/list`
 * and a real page websocket, so the socket lifecycle (attach only with a
 * viewer, one socket shared by many, released by the last) is asserted on
 * connections that actually opened and closed, and the allowlist on bytes
 * that actually did or did not cross the wire.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyWebsocket from "@fastify/websocket";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBrowserPreviewFrame, type BrowserPreviewServerMessage, type WsServerEvent } from "@dispatch/shared";
import { EventBus } from "../bus.js";
import {
  BrowserPreviewService,
  CdpMethodNotAllowedError,
  CdpSocket,
  jpegSize,
  type PreviewViewer,
} from "./browser-preview.js";
import { removeTemp } from "../temp.testkit.js";

/** Just enough JPEG for `jpegSize`: SOI, then a SOF0 for 1280×800. */
const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x20, 0x05, 0x00, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03,
  0x11, 0x01, 0xff, 0xd9,
]);

interface FakeSocket {
  send(data: string): void;
  close(): void;
  on(ev: string, fn: (...a: unknown[]) => void): void;
}

/** A fake Chrome: one page list, page websockets that log what they were sent. */
class FakeCdp {
  app!: FastifyInstance;
  port = 0;
  targets = [{ id: "P1", type: "page", title: "Home", url: "http://localhost/" }];
  /** Every CDP method received, in order. */
  received: { method: string; params: Record<string, unknown> }[] = [];
  connections = 0;
  open = new Set<FakeSocket>();

  async start(host = "127.0.0.1", port = 0): Promise<void> {
    this.app = Fastify();
    await this.app.register(fastifyWebsocket);
    this.app.get("/json/version", async () => ({
      Browser: "HeadlessChrome/0",
      webSocketDebuggerUrl: `ws://${host}:${this.port}/devtools/browser/fake-${host}`,
    }));
    this.app.get("/json/list", async () =>
      this.targets.map((t) => ({ ...t, webSocketDebuggerUrl: `ws://127.0.0.1:${this.port}/devtools/page/${t.id}` })),
    );
    this.app.get("/devtools/page/:id", { websocket: true }, (raw) => {
      const socket = raw as unknown as FakeSocket;
      this.connections++;
      this.open.add(socket);
      socket.on("close", () => this.open.delete(socket));
      socket.on("message", (data: unknown) => {
        const msg = JSON.parse(String(data)) as { id: number; method: string; params: Record<string, unknown> };
        this.received.push({ method: msg.method, params: msg.params });
        const result = msg.method === "Page.captureScreenshot" ? { data: FAKE_JPEG.toString("base64") } : {};
        socket.send(JSON.stringify({ id: msg.id, result }));
      });
    });
    await this.app.listen({ port, host });
    this.port = (this.app.server.address() as { port: number }).port;
  }

  /** Push a screencast frame to every attached client. */
  frame(sessionId: number, metadata: Record<string, number> = { deviceWidth: 1280, deviceHeight: 800 }): void {
    for (const s of this.open) {
      s.send(JSON.stringify({ method: "Page.screencastFrame", params: { data: FAKE_JPEG.toString("base64"), metadata, sessionId } }));
    }
  }

  methods(): string[] {
    return this.received.map((r) => r.method);
  }

  async stop(): Promise<void> {
    await this.app.close();
  }
}

/** A viewer that records everything and drains frames only when told to. */
class TestViewer implements PreviewViewer {
  json: BrowserPreviewServerMessage[] = [];
  frames: Uint8Array[] = [];
  held: (() => void)[] = [];
  closedWith: { code: number; reason: string } | null = null;
  constructor(private readonly autoDrain = true) {}
  sendJson(msg: BrowserPreviewServerMessage): void {
    this.json.push(msg);
  }
  sendFrame(frame: Uint8Array, drained: () => void): void {
    this.frames.push(frame);
    if (this.autoDrain) drained();
    else this.held.push(drained);
  }
  close(code: number, reason: string): void {
    this.closedWith = { code, reason };
  }
}

async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 10));
  }
}

let fake: FakeCdp;
let owner: string;
let bus: EventBus;
let service: BrowserPreviewService;

async function writeDescriptor(server: string, extra: Record<string, unknown> = {}): Promise<void> {
  await writeFile(
    join(owner, `preview-${server}.json`),
    JSON.stringify({ v: 1, server, shimPid: process.pid, startedAt: Date.now(), port: fake.port, pid: process.pid, ...extra }),
  );
}

beforeEach(async () => {
  fake = new FakeCdp();
  await fake.start();
  owner = await mkdtemp(join(tmpdir(), "preview-svc-"));
  bus = new EventBus();
  service = new BrowserPreviewService({
    bus,
    ownerDirOf: () => owner,
    probeTimeoutMs: 500,
    targetPollMs: 50,
    log: () => {},
  });
  service.start();
});

afterEach(async () => {
  await service.dispose();
  await fake.stop();
  await removeTemp(owner);
});

describe("status", () => {
  it("reports a live server with its pages, and opens no CDP socket to do it", async () => {
    await writeDescriptor("playwright");
    const status = await service.status("c1");
    expect(status.servers).toEqual([
      { server: "playwright", state: "live", targets: [{ id: "P1", title: "Home", url: "http://localhost/" }] },
    ]);
    expect(fake.connections).toBe(0);
  });

  it("no-browser when the port answers nothing, absent when the shim is dead, remote when placed", async () => {
    await writeDescriptor("playwright", { port: 1 });
    await writeDescriptor("chrome-devtools", { remote: true, port: undefined });
    expect((await service.status("c1")).servers).toEqual([
      { server: "playwright", state: "no-browser", targets: [] },
      { server: "chrome-devtools", state: "remote", targets: [] },
    ]);

    const dead = new BrowserPreviewService({ ownerDirOf: () => owner, isAlive: () => false, log: () => {} });
    expect((await dead.status("c1")).servers).toEqual([]);
  });

  it("does not show whatever answers the port when the agent's own browser is not running", async () => {
    // e.g. the agent closed its browser and something else took the port.
    await writeDescriptor("playwright");
    const strict = new BrowserPreviewService({ ownerDirOf: () => owner, browserProcess: async () => "absent", log: () => {} });
    expect((await strict.status("c1")).servers).toEqual([{ server: "playwright", state: "no-browser", targets: [] }]);
    expect(await strict.attach("c1", "playwright", "P1", new TestViewer())).toBeNull();
    expect(fake.connections).toBe(0);
  });

  it("finds the browser on [::1] — where Chrome falls back when 127.0.0.1:<port> was taken", async () => {
    const v6 = new FakeCdp();
    try {
      await v6.start("::1");
    } catch {
      return; // no IPv6 loopback on this machine
    }
    try {
      await writeFile(
        join(owner, "preview-playwright.json"),
        JSON.stringify({ v: 1, server: "playwright", shimPid: process.pid, startedAt: 1, port: v6.port, pid: process.pid }),
      );
      const v = new TestViewer();
      expect((await service.status("c1")).servers[0]).toMatchObject({ state: "live" });
      expect(await service.attach("c1", "playwright", "P1", v)).not.toBeNull();
      await until(() => v6.connections === 1);
    } finally {
      await v6.stop();
    }
  });

  it("declines when CDP answers on BOTH addresses — a collision it cannot attribute", async () => {
    const v6 = new FakeCdp();
    try {
      await v6.start("::1", fake.port);
    } catch {
      return; // no IPv6 loopback, or the OS refused the shared port
    }
    try {
      await writeDescriptor("playwright");
      expect((await service.status("c1")).servers).toEqual([{ server: "playwright", state: "no-browser", targets: [] }]);
      expect(await service.attach("c1", "playwright", "P1", new TestViewer())).toBeNull();
      expect(fake.connections + v6.connections).toBe(0);
    } finally {
      await v6.stop();
    }
  });
});

describe("attach / detach", () => {
  it("attaches lazily, primes with a screenshot, shares one socket, and releases on the last detach", async () => {
    await writeDescriptor("playwright");
    const a = new TestViewer();
    const ha = await service.attach("c1", "playwright", "P1", a);
    expect(ha).not.toBeNull();
    expect(a.json[0]).toEqual({ type: "ready", server: "playwright", targetId: "P1", control: false });
    await until(() => fake.methods().includes("Page.startScreencast") && a.frames.length > 0);
    expect(fake.methods()).toContain("Page.captureScreenshot");
    // The priming frame carries the viewport, read off the JPEG.
    const primed = decodeBrowserPreviewFrame(a.frames[0]!)!;
    expect(primed.header).toMatchObject({ seq: 1, deviceWidth: 1280, deviceHeight: 800 });
    expect(Buffer.from(primed.jpeg).equals(FAKE_JPEG)).toBe(true);

    // A second viewer rides the same socket and gets the latest frame at once.
    const b = new TestViewer();
    const hb = await service.attach("c1", "playwright", "P1", b);
    expect(fake.connections).toBe(1);
    expect(b.frames).toHaveLength(1);

    ha!.detach();
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.methods()).not.toContain("Page.stopScreencast");
    expect(fake.open.size).toBe(1);

    hb!.detach();
    await until(() => fake.open.size === 0);
    expect(fake.methods()).toContain("Page.stopScreencast");
  });

  it("refuses an unknown page without opening a socket", async () => {
    await writeDescriptor("playwright");
    expect(await service.attach("c1", "playwright", "NOPE", new TestViewer())).toBeNull();
    expect(fake.connections).toBe(0);
  });

  it("acks a frame to Chrome only once the SLOWEST viewer has drained it", async () => {
    await writeDescriptor("playwright");
    const fast = new TestViewer(true);
    const slow = new TestViewer(false);
    await service.attach("c1", "playwright", "P1", fast);
    await service.attach("c1", "playwright", "P1", slow);
    await until(() => fake.methods().includes("Page.startScreencast"));

    fake.frame(7, { deviceWidth: 1280, deviceHeight: 800, scrollOffsetY: 40 });
    await until(() => slow.held.length > 0 && fast.frames.length >= 2);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.received.filter((r) => r.method === "Page.screencastFrameAck")).toEqual([]);

    // Header carries the screencast metadata.
    const header = decodeBrowserPreviewFrame(fast.frames.at(-1)!)!.header;
    expect(header).toMatchObject({ deviceWidth: 1280, deviceHeight: 800, scrollOffsetY: 40 });

    for (const d of slow.held.splice(0)) d();
    await until(() => fake.methods().includes("Page.screencastFrameAck"));
    expect(fake.received.find((r) => r.method === "Page.screencastFrameAck")!.params).toEqual({ sessionId: 7 });
  });

  it("a viewer leaving with a frame in flight no longer holds the ack", async () => {
    await writeDescriptor("playwright");
    const fast = new TestViewer(true);
    const stuck = new TestViewer(false);
    await service.attach("c1", "playwright", "P1", fast);
    const hs = await service.attach("c1", "playwright", "P1", stuck);
    await until(() => fake.methods().includes("Page.startScreencast"));
    fake.frame(3);
    await until(() => stuck.held.length > 0);
    hs!.detach();
    await until(() => fake.methods().includes("Page.screencastFrameAck"));
  });

  it("tells viewers when the page list changes, and closes a viewer whose page closed", async () => {
    await writeDescriptor("playwright");
    const v = new TestViewer();
    await service.attach("c1", "playwright", "P1", v);
    fake.targets = [...fake.targets, { id: "P2", type: "page", title: "New tab", url: "about:blank" }];
    await until(() => v.json.some((m) => m.type === "targets"));
    expect(v.json.find((m) => m.type === "targets")).toMatchObject({ targets: [{ id: "P1" }, { id: "P2" }] });

    fake.targets = [fake.targets[1]!];
    await until(() => v.closedWith !== null);
    expect(v.json.at(-1)).toMatchObject({ type: "closed" });
    expect(v.closedWith!.code).toBe(4410);
  });
});

describe("input", () => {
  it("drops input until this viewer turns control on, then forwards it", async () => {
    await writeDescriptor("playwright");
    const v = new TestViewer();
    const h = (await service.attach("c1", "playwright", "P1", v))!;
    await until(() => fake.methods().includes("Page.startScreencast"));

    h.receive({ type: "mouse", event: "down", x: 10, y: 20 });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.methods()).not.toContain("Input.dispatchMouseEvent");
    expect(v.json.at(-1)).toMatchObject({ type: "error" });

    h.receive({ type: "control", on: true });
    expect(v.json.at(-1)).toEqual({ type: "control", on: true });
    h.receive({ type: "mouse", event: "down", x: 10, y: 20 });
    h.receive({ type: "key", event: "down", key: "a", code: "KeyA", text: "a" });
    h.receive({ type: "key", event: "down", key: "Enter", keyCode: 13 });
    h.receive({ type: "text", text: "hello" });
    await until(() => fake.methods().includes("Input.insertText"));
    expect(fake.received.find((r) => r.method === "Input.dispatchMouseEvent")!.params).toMatchObject({
      type: "mousePressed",
      x: 10,
      y: 20,
      button: "left",
      clickCount: 1,
    });
    const keys = fake.received.filter((r) => r.method === "Input.dispatchKeyEvent").map((r) => r.params);
    expect(keys[0]).toMatchObject({ type: "keyDown", key: "a", text: "a" });
    expect(keys[1]).toMatchObject({ type: "rawKeyDown", key: "Enter", windowsVirtualKeyCode: 13 });
    expect(keys[1]!.text).toBeUndefined();

    // Control is per connection: a second viewer starts without it.
    const other = new TestViewer();
    const h2 = (await service.attach("c1", "playwright", "P1", other))!;
    const before = fake.received.length;
    h2.receive({ type: "mouse", event: "up", x: 1, y: 1 });
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.received.slice(before).map((r) => r.method)).not.toContain("Input.dispatchMouseEvent");
  });
});

describe("allowlist", () => {
  it("refuses anything outside it before a byte is written", async () => {
    const cdp = await CdpSocket.open(`ws://127.0.0.1:${fake.port}/devtools/page/P1`, 2_000);
    for (const method of ["Target.createTarget", "Page.bringToFront", "Emulation.setDeviceMetricsOverride", "Runtime.evaluate"]) {
      await expect(cdp.send(method as "Page.startScreencast")).rejects.toBeInstanceOf(CdpMethodNotAllowedError);
    }
    await cdp.send("Page.captureScreenshot");
    expect(fake.methods()).toEqual(["Page.captureScreenshot"]);
    cdp.close();
  });
});

describe("presence on the bus", () => {
  function events(): WsServerEvent[] {
    const seen: WsServerEvent[] = [];
    bus.subscribe((e) => {
      if (e.type === "chat-browser") seen.push(e);
    });
    return seen;
  }
  const toolUse = (id: string, server: string, name: string, input: Record<string, unknown> = {}) =>
    bus.publish({
      type: "chat-message",
      chatId: "c1",
      message: { id: `m-${id}`, chatId: "c1", ts: 1, kind: "tool_use", toolUseId: id, name: `mcp__${server}__${name}`, input, server },
    } as WsServerEvent);
  const toolResult = (id: string) =>
    bus.publish({
      type: "chat-message",
      chatId: "c1",
      message: { id: `r-${id}`, chatId: "c1", ts: 2, kind: "tool_result", toolUseId: id, ok: true },
    } as WsServerEvent);

  it("raises on a browser call's result when a local descriptor exists, clears when the session ends", async () => {
    const seen = events();
    await writeDescriptor("playwright");
    toolUse("t1", "playwright", "browser_navigate");
    toolResult("t1");
    await until(() => seen.length === 1);
    expect(seen[0]).toEqual({ type: "chat-browser", chatId: "c1", servers: ["playwright"] });
    expect(service.presence("c1")).toEqual(["playwright"]);

    // A second call on the same server says nothing new.
    toolUse("t2", "playwright", "browser_click");
    toolResult("t2");
    await new Promise((r) => setTimeout(r, 30));
    expect(seen).toHaveLength(1);

    bus.publish({ type: "chat-status", chatId: "c1", status: "done" });
    expect(seen[1]).toEqual({ type: "chat-browser", chatId: "c1", servers: [] });
  });

  it("stays quiet for a remote (placed) server and for other MCP servers", async () => {
    const seen = events();
    await writeDescriptor("chrome-devtools", { remote: true, port: undefined });
    toolUse("t1", "chrome-devtools", "navigate_page");
    toolResult("t1");
    toolUse("t2", "dispatch-memory", "recall");
    toolResult("t2");
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual([]);
  });

  it("pauses the screencast across an open performance trace", async () => {
    await writeDescriptor("chrome-devtools");
    const v = new TestViewer();
    await service.attach("c1", "chrome-devtools", "P1", v);
    await until(() => fake.methods().includes("Page.startScreencast"));

    toolUse("t1", "chrome-devtools", "performance_start_trace", { reload: false, autoStop: false });
    await until(() => fake.methods().includes("Page.stopScreencast"));
    expect(v.json.at(-1)).toMatchObject({ type: "paused" });

    // autoStop:false — the trace outlives the call; still paused.
    toolResult("t1");
    await new Promise((r) => setTimeout(r, 30));
    expect(v.json.at(-1)).toMatchObject({ type: "paused" });

    toolUse("t2", "chrome-devtools", "performance_stop_trace");
    toolResult("t2");
    await until(() => v.json.at(-1)?.type === "resumed");
    await until(() => fake.methods().filter((m) => m === "Page.startScreencast").length === 2);
  });

  it("a viewer that joins while paused is told so at once, not left waiting for a frame", async () => {
    await writeDescriptor("chrome-devtools");
    const first = new TestViewer();
    const h = await service.attach("c1", "chrome-devtools", "P1", first);
    await until(() => fake.methods().includes("Page.startScreencast"));
    toolUse("t1", "chrome-devtools", "performance_start_trace", { reload: false, autoStop: false });
    toolResult("t1");
    await until(() => first.json.at(-1)?.type === "paused");

    // Joins the shared attachment while it is held.
    const late = new TestViewer();
    const h2 = await service.attach("c1", "chrome-devtools", "P1", late);
    expect(late.json.map((m) => m.type)).toEqual(["ready", "paused"]);

    // And one whose attachment is CREATED held, because nobody was watching.
    h?.detach();
    h2?.detach();
    const fresh = new TestViewer();
    await service.attach("c1", "chrome-devtools", "P1", fresh);
    expect(fresh.json.map((m) => m.type)).toEqual(["ready", "paused"]);
  });
});

describe("measurement pause across turn ends", () => {
  const publishTool = (kind: "tool_use" | "tool_result", id: string, name = "lighthouse_audit", input: Record<string, unknown> = {}) =>
    bus.publish({
      type: "chat-message",
      chatId: "c1",
      message:
        kind === "tool_use"
          ? { id: `m-${id}`, chatId: "c1", ts: 1, kind, toolUseId: id, name: `mcp__chrome-devtools__${name}`, input, server: "chrome-devtools" }
          : { id: `r-${id}`, chatId: "c1", ts: 2, kind, toolUseId: id, ok: true },
    } as WsServerEvent);

  it("a STOPPED turn releases a pause whose call will never return", async () => {
    await writeDescriptor("chrome-devtools");
    const v = new TestViewer();
    await service.attach("c1", "chrome-devtools", "P1", v);
    await until(() => fake.methods().includes("Page.startScreencast"));

    publishTool("tool_use", "t1");
    await until(() => v.json.at(-1)?.type === "paused");
    // The human pressed stop: no tool_result, the turn just settles.
    bus.publish({ type: "chat-status", chatId: "c1", status: "idle" });
    await until(() => v.json.at(-1)?.type === "resumed");
  });

  it("an open trace survives the turn ending; only stop_trace (or the runtime ending) releases it", async () => {
    await writeDescriptor("chrome-devtools");
    const v = new TestViewer();
    await service.attach("c1", "chrome-devtools", "P1", v);
    await until(() => fake.methods().includes("Page.startScreencast"));

    publishTool("tool_use", "t1", "performance_start_trace", { reload: false, autoStop: false });
    publishTool("tool_result", "t1");
    await until(() => v.json.at(-1)?.type === "paused");
    bus.publish({ type: "chat-status", chatId: "c1", status: "idle" });
    await new Promise((r) => setTimeout(r, 30));
    expect(v.json.at(-1)).toMatchObject({ type: "paused" });

    bus.publish({ type: "chat-status", chatId: "c1", status: "done" });
    await until(() => v.json.at(-1)?.type === "resumed");
  });
});

describe("jpegSize", () => {
  it("reads the SOF dimensions", () => {
    expect(jpegSize(FAKE_JPEG)).toEqual({ width: 1280, height: 800 });
    expect(jpegSize(Buffer.from([1, 2, 3]))).toBeNull();
  });
});
