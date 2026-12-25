import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.js";
import { takedownFailure } from "./takedownFailure.js";

/** The real client call against a faked wire: the bug was in what the call does with a 409. */
const failure = (call: () => Promise<unknown>): Promise<unknown> =>
  call().then(() => { throw new Error("expected a failure"); }, (err: unknown) => err);

const answers = (status: number, error: string) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false, error }), { status })));

afterEach(() => vi.unstubAllGlobals());

describe("a stop or restart that fails", () => {
  it("is refused in the server's words", async () => {
    answers(409, "Dispatch is already shutting down");
    expect(takedownFailure("Restart", await failure(() => api.restart.request(true)))).toEqual({
      level: "error", text: "Couldn't restart Dispatch", detail: "Dispatch is already shutting down",
    });
    answers(503, "stop it from the terminal");
    expect(takedownFailure("Stop", await failure(() => api.shutdown()))).toEqual({
      level: "error", text: "Couldn't stop Dispatch", detail: "stop it from the terminal",
    });
  });

  it("says the reply never arrived only when none did", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    expect(takedownFailure("Stop", await failure(() => api.shutdown()))).toEqual({
      level: "warn", text: "Stop requested, but the reply never arrived", detail: "Failed to fetch",
    });
  });
});
