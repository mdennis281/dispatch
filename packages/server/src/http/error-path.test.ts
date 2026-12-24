/**
 * The central error path, on a bare Fastify instance with routes that fail on
 * purpose: what a client is sent, what the log keeps, and that the two carry
 * the same id.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { HttpError, REQUEST_ID_HEADER } from "@dispatch/shared";
import { captureLogs, resetLoggingForTest } from "../log.js";
import { registerRequestLog } from "../request-log.js";
import { frameworkErrorReply, newRequestId, registerErrorPath, UNEXPECTED_ERROR_MESSAGE } from "./error-path.js";

class Conflict extends HttpError {
  constructor() {
    super(409, "already running", { detail: { code: "busy" } });
  }
}

let app: FastifyInstance;
let logs: ReturnType<typeof captureLogs>;

beforeEach(() => {
  resetLoggingForTest({});
  logs = captureLogs({ level: "debug" });
  app = Fastify({ logger: false, genReqId: newRequestId, frameworkErrors: frameworkErrorReply, bodyLimit: 64 });
  registerErrorPath(app, { isContractPath: (url) => url.startsWith("/api/integration/"), ownsNotFound: true });
  registerRequestLog(app);
  app.get("/api/ok", async () => ({ ok: true }));
  app.post("/api/conflict", async () => { throw new Conflict(); });
  app.post("/api/bug", async () => { throw new TypeError("name.trim is not a function"); });
  app.get("/api/upstream", async () => { throw Object.assign(new Error("push server said gone"), { statusCode: 410, status: 410 }); });
  app.post("/api/typed", async () => {
    throw new HttpError(502, 'git commit -m "secret plan" failed', { logMessage: "git commit failed: exit 1" });
  });
  app.post("/api/replied", async (_req, reply) => reply.code(404).send({ error: "chat not found" }));
  app.get("/api/thrown-text", async () => { throw "just text"; });
  app.get("/api/integration/x", async (_req, reply) => reply.code(403).send({ error: "no scope" }));
});

afterEach(async () => {
  logs.restore();
  await app.close();
});

describe("what a failure is answered with", () => {
  it("answers a declared error with its own status, words and detail", async () => {
    const res = await app.inject({ method: "POST", url: "/api/conflict" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "already running", code: "busy", requestId: res.headers[REQUEST_ID_HEADER] });
  });

  it("answers a fault with a fixed sentence, and keeps its message and stack in the log under the same id", async () => {
    const res = await app.inject({ method: "POST", url: "/api/bug" });
    expect(res.statusCode).toBe(500);
    const id = res.headers[REQUEST_ID_HEADER] as string;
    expect(res.json()).toEqual({ error: UNEXPECTED_ERROR_MESSAGE, requestId: id });
    const [line] = logs.records.filter((r) => r.reqId === id);
    expect(line).toMatchObject({ scope: "http", level: "error", msg: "request failed", status: 500 });
    expect(line!.err).toMatchObject({ name: "TypeError", message: "name.trim is not a function" });
    expect(line!.err!.stack).toMatch(/error-path\.test/);
  });

  it("does not take a status from an error that merely has one", async () => {
    // web-push and HTTP clients put the UPSTREAM's status on theirs.
    const res = await app.inject({ method: "GET", url: "/api/upstream" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe(UNEXPECTED_ERROR_MESSAGE);
  });

  it("answers a thrown non-error as a fault", async () => {
    const res = await app.inject({ method: "GET", url: "/api/thrown-text" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error).toBe(UNEXPECTED_ERROR_MESSAGE);
  });

  it("keeps Fastify's own refusals, in the one envelope", async () => {
    const big = await app.inject({ method: "POST", url: "/api/bug", payload: { a: "x".repeat(100) } });
    expect(big.statusCode).toBe(413);
    expect(big.json()).toEqual({ error: expect.stringMatching(/too large/i), requestId: big.headers[REQUEST_ID_HEADER] });
    const type = await app.inject({ method: "POST", url: "/api/bug", payload: "a", headers: { "content-type": "x/y" } });
    expect(type.statusCode).toBe(415);
    expect(type.json().error).toMatch(/unsupported media type/i);
    expect(type.json()).not.toHaveProperty("statusCode");
  });

  it("answers a URL it cannot decode, and one that is no route, the same way", async () => {
    const bad = await app.inject({ method: "GET", url: "/api/%zz" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toEqual({ error: expect.stringContaining("not a valid url"), requestId: bad.headers[REQUEST_ID_HEADER] });
    const none = await app.inject({ method: "GET", url: "/api/nope" });
    expect(none.statusCode).toBe(404);
    expect(none.json()).toEqual({ error: "Not found", requestId: none.headers[REQUEST_ID_HEADER] });
  });
});

describe("the request id", () => {
  it("is on every reply, and in an error body a handler wrote itself", async () => {
    const ok = await app.inject({ method: "GET", url: "/api/ok" });
    expect(ok.headers[REQUEST_ID_HEADER]).toMatch(/^[0-9a-f]{10}$/);
    expect(ok.json()).toEqual({ ok: true });
    const replied = await app.inject({ method: "POST", url: "/api/replied" });
    expect(replied.json()).toEqual({ error: "chat not found", requestId: replied.headers[REQUEST_ID_HEADER] });
  });

  it("cannot be chosen by the caller", async () => {
    const res = await app.inject({ method: "GET", url: "/api/ok", headers: { [REQUEST_ID_HEADER]: "mine", "request-id": "mine" } });
    expect(res.headers[REQUEST_ID_HEADER]).not.toBe("mine");
  });

  it("stays out of a body that is somebody else's contract, and on its header", async () => {
    const res = await app.inject({ method: "GET", url: "/api/integration/x" });
    expect(res.json()).toEqual({ error: "no scope" });
    expect(res.headers[REQUEST_ID_HEADER]).toMatch(/^[0-9a-f]{10}$/);
  });
});

describe("what the log keeps", () => {
  const lineFor = (id: unknown) => logs.records.find((r) => r.reqId === id);

  it("has a line for EVERY failure someone was handed an id for, with the stack only on the first", async () => {
    const ids: unknown[] = [];
    for (let i = 0; i < 3; i++) ids.push((await app.inject({ method: "POST", url: "/api/bug" })).headers[REQUEST_ID_HEADER]);
    expect(ids.map((id) => lineFor(id)?.err?.message)).toEqual(Array(3).fill("name.trim is not a function"));
    expect(ids.map((id) => !!lineFor(id)?.err?.stack)).toEqual([true, false, false]);
    expect(lineFor(ids[1])).toMatchObject({ level: "error", repeat: true });
  });

  it("tells apart two faults wrapped in the same words, and keeps the cause on a repeat", async () => {
    const thrown = [new Error("A broke"), new Error("B broke"), new Error("B broke")];
    app.post("/api/wrapped", async () => { throw new HttpError(500, "The plugin failed.", { cause: thrown.shift() }); });
    const lines = [];
    for (let i = 0; i < 3; i++) lines.push(lineFor((await app.inject({ method: "POST", url: "/api/wrapped" })).headers[REQUEST_ID_HEADER]));
    expect(lines.map((l) => [l?.err?.cause?.message, !!l?.err?.cause?.stack])).toEqual([
      ["A broke", true], ["B broke", true], ["B broke", false],
    ]);
  });

  it("records a refused action at info by its error's name, and a refused read at debug", async () => {
    const acted = await app.inject({ method: "POST", url: "/api/conflict" });
    const line = lineFor(acted.headers[REQUEST_ID_HEADER]);
    expect(line).toMatchObject({ level: "info", msg: "request refused", status: 409, route: "POST /api/conflict", error: "Conflict" });
    // The person has the words; the log does not need what they may quote.
    expect(JSON.stringify(line)).not.toContain("already running");
    const read = await app.inject({ method: "GET", url: "/api/integration/x" });
    expect(lineFor(read.headers[REQUEST_ID_HEADER])).toMatchObject({ level: "debug", status: 403 });
    const scanned = await app.inject({ method: "POST", url: "/wp-login.php" });
    expect(lineFor(scanned.headers[REQUEST_ID_HEADER])).toMatchObject({ level: "debug", status: 404 });
  });

  it("keeps an error's log words where its message quotes what the user wrote", async () => {
    const res = await app.inject({ method: "POST", url: "/api/typed" });
    expect(res.json().error).toContain("secret plan");
    const line = lineFor(res.headers[REQUEST_ID_HEADER]);
    expect(line!.err!.message).toBe("git commit failed: exit 1");
    expect(JSON.stringify(line)).not.toContain("secret plan");
  });
});
