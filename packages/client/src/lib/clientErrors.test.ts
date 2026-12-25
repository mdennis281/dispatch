import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./apiError.js";
import {
  PER_MINUTE, PER_PAGE, REPEAT_WINDOW_MS, createReporter, installClientErrorReporting, reportRenderError,
  reportUnexpectedResponse, type ReporterDeps,
} from "./clientErrors.js";
import { useAuth } from "../stores/auth.js";

type Sent = Parameters<ReporterDeps["send"]>[0];

function reporter(over: Partial<ReporterDeps> = {}) {
  const sent: Sent[] = [];
  const tasks: Array<() => void> = [];
  const clock = { now: 0 };
  const capture = createReporter({
    context: () => ({ build: "b1", view: "chat", chatId: "c1" }),
    send: (r) => sent.push(r),
    now: () => clock.now,
    later: (fn) => tasks.push(fn),
    ...over,
  });
  const settle = () => tasks.splice(0).forEach((fn) => fn());
  return { capture, sent, clock, settle };
}

const boom = (message = "x is undefined") => Object.assign(new TypeError(message), {
  stack: `TypeError: ${message}\n    at Row (https://d.example/a.js:1:2)\n    at div`,
});

describe("createReporter", () => {
  it("sends what broke, where, and only the lines of the stack that name a place", () => {
    const r = reporter();
    r.capture("error", boom());
    r.settle();
    expect(r.sent).toEqual([expect.objectContaining({
      kind: "error", name: "TypeError", message: "x is undefined",
      stack: "    at Row (https://d.example/a.js:1:2)", build: "b1", view: "chat", chatId: "c1",
    })]);
  });

  it("sends a render error once, by the boundary's account, though the window had it first", () => {
    const r = reporter();
    r.capture("error", boom());
    r.capture("render", boom(), { where: "row m1", componentStack: "\n    at Row (https://d.example/a.js:1:2)" });
    r.settle();
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ kind: "render", where: "row m1", componentStack: expect.stringContaining("at Row") });
  });

  it("sends a failure that keeps happening once per window, with a count", () => {
    const r = reporter();
    for (let i = 0; i < 1_000; i++) {
      r.capture("render", boom());
      r.settle();
    }
    expect(r.sent).toHaveLength(1);
    r.clock.now = REPEAT_WINDOW_MS;
    r.capture("render", boom());
    r.settle();
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1]).toMatchObject({ repeats: 999 });
  });

  it("holds failures that are all different to a number a minute, and a number a page", () => {
    const r = reporter();
    for (let i = 0; i < 100; i++) r.capture("error", boom(`fault ${i}`));
    r.settle();
    expect(r.sent).toHaveLength(PER_MINUTE);
    for (let m = 1; m < 60; m++) {
      r.clock.now = m * 60_000;
      for (let i = 0; i < 100; i++) r.capture("error", boom(`fault ${m} ${i}`));
      r.settle();
    }
    expect(r.sent).toHaveLength(PER_PAGE);
  });

  it("says when the budget was spent, and nothing about the failure was kept", () => {
    const r = reporter();
    const kept = Array.from({ length: PER_MINUTE + 1 }, (_, i) => r.capture("error", boom(`fault ${i}`)));
    expect(kept).toEqual([...Array(PER_MINUTE).fill(true), false]);
    expect(r.capture("error", boom("fault 0"))).toBe(true); // a repeat of one that was
  });

  it("sends a failed request as its id and status, never the server's words", () => {
    const r = reporter();
    r.capture("unhandledrejection", new ApiError(500, "No chat called buy milk", { error: "buy milk" }, "3f9a2b1c0d"));
    r.settle();
    expect(r.sent[0]).toMatchObject({ name: "ApiError", requestId: "3f9a2b1c0d", status: 500 });
    expect(JSON.stringify(r.sent)).not.toContain("milk");
  });

  it("tells two failed requests apart by who asked, though both failed in the same helper", () => {
    const failed = (caller: string, id: string) => Object.assign(new ApiError(500, "x", undefined, id), {
      stack: `ApiError: x\n    at failureOf (https://d.example/a.js:1:2)\n    at async ${caller} (https://d.example/a.js:3:4)`,
    });
    const r = reporter();
    r.capture("unhandledrejection", failed("loadChats", "aaaaaaaaaa"));
    r.capture("unhandledrejection", failed("commit", "bbbbbbbbbb"));
    r.settle();
    r.capture("unhandledrejection", failed("loadChats", "cccccccccc"));
    r.settle();
    expect(r.sent.map((s) => s.requestId)).toEqual(["aaaaaaaaaa", "bbbbbbbbbb"]);
  });

  it("knows a render error again though the window and the boundary saw different stacks", () => {
    const at = (rest: string) => Object.assign(boom(), { stack: `TypeError: x\n    at Row (https://d.example/a.js:1:2)\n    at ${rest} (https://d.example/r.js:1:2)` });
    const r = reporter();
    for (let i = 0; i < 3; i++) {
      r.capture("error", at("replay"));
      r.capture("render", at("beginWork"), { where: "row m1" });
      r.settle();
    }
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ kind: "render", where: "row m1" });
  });

  it("says of a thrown value that is no error only what type it was", () => {
    const r = reporter();
    r.capture("unhandledrejection", "buy milk");
    r.settle();
    expect(r.sent[0]).toMatchObject({ name: "NonError", message: "a value of type string was thrown" });
  });

  it("leaves out what is no failure", () => {
    const r = reporter();
    r.capture("unhandledrejection", new DOMException("The user aborted a request.", "AbortError"));
    r.capture("error", { message: "ResizeObserver loop completed with undelivered notifications." });
    r.capture("error", { message: "Script error." });
    r.settle();
    expect(r.sent).toEqual([]);
  });

  it("never throws, whatever it is handed", () => {
    const hostile = { get message(): string { throw new Error("no"); } };
    const r = reporter({ context: () => { throw new Error("no store yet"); } });
    expect(() => { r.capture("error", hostile); r.capture("error", boom()); r.settle(); }).not.toThrow();
  });
});

describe("a response of another shape", () => {
  afterEach(() => vi.unstubAllGlobals());

  // They come several at a time, as a page loads. Out of the same budget, the crash that
  // one of them causes a moment later would be the report that is dropped.
  it("does not use up the reports of the crash it may cause", async () => {
    const posted: Array<{ kind: string; message: string }> = [];
    vi.stubGlobal("window", { addEventListener: () => {} });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }));
    useAuth.getState().applyStatus({ enabled: false, configured: false, firstRunDismissed: true, user: null });
    installClientErrorReporting(() => ({ view: "chat" }));

    const kept = Array.from({ length: PER_MINUTE + 3 }, (_, i) => reportUnexpectedResponse(`GET /api/r${i} id: invalid_type`));
    reportRenderError(boom(), { where: "app" });
    await vi.waitFor(() => expect(posted).toHaveLength(PER_MINUTE + 1));

    expect(kept.filter(Boolean)).toHaveLength(PER_MINUTE);
    expect(posted[0]).toMatchObject({ kind: "response", name: "UnexpectedResponse", message: "GET /api/r0 id: invalid_type" });
    expect(posted.at(-1)).toMatchObject({ kind: "render", message: "x is undefined" });
  });
});
