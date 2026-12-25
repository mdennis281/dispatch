/**
 * `GET /api/integration/chats/:id/stream` over a real socket: the headers a
 * proxy needs to leave it unbuffered, the gate's scope and allowlist, frames
 * as the bus produces them, `Last-Event-ID` resume, one request against the
 * rate limit, and the stream ending when its token is revoked.
 *
 * The engine's replay/dedupe rules are covered in services/chat-stream.test.ts;
 * this file is about the HTTP around them.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, type AddressInfo } from "node:net";
import type { ChatMessage } from "@dispatch/shared";
import { buildApp } from "../app.js";
import { EventBus } from "../bus.js";
import { Store } from "../store/index.js";
import { seedDefaultProvider } from "../harness/registry.testkit.js";
import { streamTimings } from "./integration-stream.js";
import { removeTemp } from "../temp.testkit.js";

const dirs: string[] = [];
const saved = { ...streamTimings };
afterEach(async () => {
  Object.assign(streamTimings, saved);
  await Promise.all(dirs.splice(0).map((dir) => removeTemp(dir)));
});

type App = Awaited<ReturnType<typeof buildApp>>;

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "dispatch-stream-"));
  dirs.push(dir);
  const store = new Store(dir);
  const instance = await buildApp({
    store,
    bus: new EventBus(),
    config: { port: 0, host: "127.0.0.1", dataDir: dir, maxActiveSessions: 1, idleSessionMinutes: 30 },
  });
  await seedDefaultProvider(store);
  const boot = await instance.inject({
    method: "POST",
    url: "/api/auth/bootstrap",
    headers: { "user-agent": "Mozilla/5.0 Chrome/126.0 Windows NT 10.0", "x-dispatch-session": "refresh" },
    payload: { username: "Owner", password: "correct horse battery staple", canonicalUrl: "http://localhost" },
  });
  const access = (boot.json() as { accessToken: string }).accessToken;
  const auth = { authorization: `Bearer ${access}` };
  const projectA = (await instance.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "a", repoPath: join(dir, "a"), worktreeRoot: "wt" } })).json() as { id: string };
  const projectB = (await instance.inject({ method: "POST", url: "/api/projects", headers: auth, payload: { name: "b", repoPath: join(dir, "b"), worktreeRoot: "wt" } })).json() as { id: string };
  const chatA = (await instance.inject({ method: "POST", url: "/api/chats", headers: auth, payload: { projectId: projectA.id, title: "in a" } })).json() as { id: string };
  const chatB = (await instance.inject({ method: "POST", url: "/api/chats", headers: auth, payload: { projectId: projectB.id, title: "in b" } })).json() as { id: string };
  const mint = async (scopes: string[], projectIds?: string[]) => {
    const r = await instance.inject({ method: "POST", url: "/api/auth/tokens", headers: auth, payload: { name: "genie", scopes, ...(projectIds ? { projectIds } : {}) } });
    return r.json() as { token: string; summary: { id: string } };
  };
  await instance.listen({ port: 0, host: "127.0.0.1" });
  const origin = `http://127.0.0.1:${(instance.server.address() as AddressInfo).port}`;
  return { instance, store, access, projectA, chatA, chatB, mint, origin };
}

/** Persist then publish — the broker's order. */
async function land(instance: App, row: ChatMessage): Promise<void> {
  const saved = await instance.cm.store.appendMessage(row);
  instance.cm.bus.publish({ type: "chat-message", chatId: row.chatId, message: saved });
}

interface SseFrame {
  id?: string;
  event?: string;
  data?: unknown;
}

/** A minimal SSE reader: `next(pred)` resolves with the first frame matching. */
function reader(response: Response) {
  const body = response.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const seen: SseFrame[] = [];
  let comments = 0;
  async function pull(): Promise<boolean> {
    const { value, done } = await body.read();
    if (done) return false;
    buf += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, at);
      buf = buf.slice(at + 2);
      const frame: SseFrame = {};
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) comments++;
        else if (line.startsWith("id: ")) frame.id = line.slice(4);
        else if (line.startsWith("event: ")) frame.event = line.slice(7);
        else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
      }
      if (frame.event) seen.push(frame);
    }
    return true;
  }
  let cursor = 0;
  return {
    seen,
    get comments() {
      return comments;
    },
    async next(event: string): Promise<SseFrame> {
      for (;;) {
        while (cursor < seen.length) {
          const f = seen[cursor++]!;
          if (f.event === event) return f;
        }
        if (!(await pull())) throw new Error(`stream ended before "${event}"; saw ${seen.map((f) => f.event).join(",")}`);
      }
    },
    async untilComment(): Promise<void> {
      const start = comments;
      while (comments === start) if (!(await pull())) throw new Error("stream ended");
    },
    cancel: () => body.cancel().catch(() => {}),
  };
}

describe("GET /api/integration/chats/:id/stream", () => {
  it("refuses without chats:read, outside the allowlist, and for an unknown row kind", async () => {
    const { instance, origin, chatA, chatB, projectA, mint } = await setup();
    try {
      const noScope = await mint(["projects:read"]);
      const r1 = await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers: { authorization: `Bearer ${noScope.token}` } });
      expect(r1.status).toBe(403);
      expect(await r1.text()).toContain("chats:read");

      const onlyA = await mint(["chats:read"], [projectA.id]);
      const r2 = await fetch(`${origin}/api/integration/chats/${chatB.id}/stream`, { headers: { authorization: `Bearer ${onlyA.token}` } });
      expect(r2.status).toBe(404);

      const r3 = await fetch(`${origin}/api/integration/chats/${chatA.id}/stream?kinds=user,nonsense`, { headers: { authorization: `Bearer ${onlyA.token}` } });
      expect(r3.status).toBe(400);
      expect(await r3.text()).toContain("nonsense");
    } finally {
      await instance.close();
    }
  });

  it("streams deltas and rows unbuffered, resumes from Last-Event-ID, and costs one request", async () => {
    const { instance, origin, chatA, mint } = await setup();
    const { token, summary } = await mint(["chats:read"]);
    const headers = { authorization: `Bearer ${token}` };
    try {
      await land(instance, { id: "u1", chatId: chatA.id, ts: 1, kind: "user", text: "hello", origin: "channel", channel: { name: "Genie" } });
      const res = await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(res.headers.get("cache-control")).toContain("no-transform");
      const sse = reader(res);
      expect((await sse.next("ready")).data).toEqual({ chatId: chatA.id, lastRowId: "u1", resumed: false });
      expect((await sse.next("status")).data).toMatchObject({ blockedOnHuman: false });

      instance.cm.bus.publish({ type: "message-chunk", chatId: chatA.id, messageId: "a1", delta: "Hi ", channel: "text" });
      const d1 = await sse.next("delta");
      expect(d1.data).toEqual({ messageId: "a1", channel: "text", offset: 0, delta: "Hi " });
      // One open stream is one request, however many frames it carries.
      const rateHits = (instance.auth.tokens as unknown as { hits: Map<string, number[]> }).hits.get(summary.id)?.length;
      expect(rateHits).toBe(1);
      expect(instance.services.chatStream.openCount(`token:${summary.id}`)).toBe(1);
      await sse.cancel();
      // Hanging up frees the slot — otherwise a client that reconnects
      // repeatedly would wedge itself at the cap.
      await vi.waitFor(() => expect(instance.services.chatStream.openCount(`token:${summary.id}`)).toBe(0));

      // Written while disconnected.
      instance.cm.bus.publish({ type: "message-chunk", chatId: chatA.id, messageId: "a1", delta: "there", channel: "text" });
      const again = reader(await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers: { ...headers, "last-event-id": d1.id! } }));
      expect((await again.next("ready")).data).toMatchObject({ resumed: true });
      expect((await again.next("delta")).data).toEqual({ messageId: "a1", channel: "text", offset: 3, delta: "there" });
      await land(instance, { id: "a1", chatId: chatA.id, ts: 2, kind: "assistant", text: "Hi there" });
      expect((await again.next("row")).data).toMatchObject({ id: "a1", kind: "assistant", text: "Hi there" });
      await again.cancel();
    } finally {
      await instance.close();
    }
  });

  it("heartbeats, and ends the stream once its token is revoked", async () => {
    streamTimings.heartbeatMs = 50;
    const { instance, origin, chatA, access, mint } = await setup();
    const { token, summary } = await mint(["chats:read"]);
    try {
      const sse = reader(await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers: { authorization: `Bearer ${token}` } }));
      await sse.next("ready");
      await sse.untilComment();
      const del = await instance.inject({ method: "DELETE", url: `/api/auth/tokens/${summary.id}`, headers: { authorization: `Bearer ${access}` } });
      expect(del.statusCode).toBe(200);
      expect((await sse.next("end")).data).toEqual({ reason: "unauthorized" });
    } finally {
      await instance.close();
    }
  });

  it("ends the stream once its token loses chats:read", async () => {
    streamTimings.heartbeatMs = 50;
    const { instance, origin, chatA, access, mint } = await setup();
    const { token, summary } = await mint(["chats:read", "projects:read"]);
    try {
      const sse = reader(await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers: { authorization: `Bearer ${token}` } }));
      await sse.next("ready");
      const patch = await instance.inject({
        method: "PATCH", url: `/api/auth/tokens/${summary.id}`, headers: { authorization: `Bearer ${access}` }, payload: { scopes: ["projects:read"] },
      });
      expect(patch.statusCode, patch.body).toBe(200);
      expect((await sse.next("end")).data).toEqual({ reason: "unauthorized" });
    } finally {
      await instance.close();
    }
  });

  it("cuts a reader that stops draining, and frees its slot", async () => {
    const { instance, origin, chatA, mint } = await setup();
    const { token, summary } = await mint(["chats:read"]);
    const key = `token:${summary.id}`;
    const { port } = new URL(origin);
    // A raw socket that sends the request and never reads a byte of the
    // answer — fetch would keep draining into its own buffer.
    const socket = connect(Number(port), "127.0.0.1");
    const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
    socket.on("error", () => {});
    try {
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      socket.pause();
      socket.write(
        [`GET /api/integration/chats/${chatA.id}/stream HTTP/1.1`, "Host: x", `Authorization: Bearer ${token}`, "", ""].join("\r\n"),
      );
      await vi.waitFor(() => expect(instance.services.chatStream.openCount(key)).toBe(1));
      // Far past the 4 MB cap plus whatever the kernel buffers on loopback.
      const delta = "x".repeat(512 * 1024);
      for (let i = 0; i < 96; i++) {
        instance.cm.bus.publish({ type: "message-chunk", chatId: chatA.id, messageId: "a1", delta, channel: "text" });
        if (instance.services.chatStream.openCount(key) === 0) break;
      }
      // Before the fix this recursed inside the cap check and never released.
      expect(instance.services.chatStream.openCount(key)).toBe(0);
      // A paused socket never reads far enough to see the server hang up;
      // drain it, and the close proves the connection really was cut.
      socket.resume();
      await closed;
    } finally {
      socket.destroy();
      await instance.close();
    }
  });

  it("ends with max-age, carrying a cursor to resume from", async () => {
    streamTimings.maxAgeMs = 100;
    const { instance, origin, chatA, mint } = await setup();
    const { token } = await mint(["chats:read"]);
    try {
      const sse = reader(await fetch(`${origin}/api/integration/chats/${chatA.id}/stream`, { headers: { authorization: `Bearer ${token}` } }));
      const end = await sse.next("end");
      expect(end.data).toEqual({ reason: "max-age" });
      expect(end.id).toBeTruthy();
    } finally {
      await instance.close();
    }
  });
});
