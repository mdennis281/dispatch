import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ messages: [] as string[], accept: true }));
vi.mock("../clientErrors.js", () => ({
  reportUnexpectedResponse: (message: string) => {
    if (sent.accept) sent.messages.push(message);
    return sent.accept;
  },
}));

import { api } from "../api.js";
import type { ResponseSchema } from "./check.js";
import { get, request, route } from "./http.js";

/** What the server answers with, whatever it is asked. */
let answer: unknown;
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent.messages = [];
  sent.accept = true;
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 })) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const chat = (over: object = {}) => ({ id: "c1", projectId: "p1", title: "Buy milk", status: "idle", createdAt: 1, updatedAt: 1, ...over });
/** Each test reads a route of its own: a reported endpoint is not checked again by this page. */
const faulty = (fault: { path: PropertyKey[]; code: string }[]): ResponseSchema<unknown> => ({
  safeParse: () => ({ success: false, error: { issues: fault } }),
});

describe("a checked response", () => {
  it("reaches the caller as it was sent, defaults not filled in and unknown keys kept", async () => {
    answer = chat({ fromTheFuture: true });
    expect(await api.chats.get("c1")).toEqual(answer);
    expect(sent.messages).toEqual([]);
  });

  it("reaches the caller when it does not match, and is reported by route and path, never by value", async () => {
    answer = [{ id: 7, title: "Buy milk" }];
    expect(await api.chats.checkpoints("chat-one")).toEqual(answer);
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0]).toMatch(/^GET \/api\/chats\/:\/checkpoints \[\]\.messageId: invalid_type/);
    expect(sent.messages[0]).not.toMatch(/chat-one|milk|7/);
  });

  it("is reported once per endpoint, whichever chat or page it was", async () => {
    answer = [{ nonsense: true }];
    await api.chats.messages("chat-one", { limit: 5 });
    await api.chats.messages("chat-two", { limit: 9, beforeId: "m1" });
    expect(sent.messages).toEqual([expect.stringMatching(/^GET \/api\/chats\/:\/messages /)]);
  });

  it("is one fault for a field that is wrong in every row, and lists five at most", async () => {
    answer = {};
    await get(route`/one-fault/${"x"}`, faulty([0, 1, 2].map((i) => ({ path: [i, "prs", i, "state"], code: "invalid_value" }))));
    await get("/many-faults", faulty(["a", "b", "c", "d", "e", "f", "g"].map((k) => ({ path: [k], code: "invalid_type" }))));
    expect(sent.messages).toEqual([
      "GET /one-fault/: [].prs[].state: invalid_value",
      "GET /many-faults a: invalid_type, b: invalid_type, c: invalid_type, d: invalid_type, e: invalid_type, and 2 more",
    ]);
  });

  it("does not repeat a record's key that does not read as a name", async () => {
    await get("/record", faulty([{ path: ["byTitle", "Buy milk", "at"], code: "invalid_type" }]));
    expect(sent.messages).toEqual(["GET /record byTitle.*.at: invalid_type"]);
  });

  it("is tried again when the report was over the budget", async () => {
    const schema = faulty([{ path: [], code: "invalid_type" }]);
    sent.accept = false;
    await get("/over-budget", schema);
    sent.accept = true;
    await get("/over-budget", schema);
    await get("/over-budget", schema);
    expect(sent.messages).toEqual(["GET /over-budget (all of it): invalid_type"]);
  });

  it("is not harmed by a check that throws", async () => {
    answer = { fine: true };
    const schema: ResponseSchema<unknown> = { safeParse: () => { throw new Error("a schema with a bug"); } };
    expect(await get("/throws", schema)).toEqual({ fine: true });
    expect(sent.messages).toEqual([]);
  });

  it("does not hand the schema to fetch", async () => {
    await request("GET", "/options", undefined, { keepalive: true, schema: faulty([]) });
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]).not.toHaveProperty("schema");
    expect(vi.mocked(globalThis.fetch).mock.calls[0]?.[1]).toHaveProperty("keepalive", true);
  });
});

describe("the name of an endpoint", () => {
  it("leaves out the query, and keeps the words after a parameter", () => {
    expect(route`/api/chats/${"x 1"}/messages${"?limit=5"}`).toEqual({ path: "/api/chats/x 1/messages?limit=5", name: "/api/chats/:/messages" });
    expect(route`/api/chats/${"x1"}/messages${""}`.name).toBe("/api/chats/:/messages");
  });

  // Without `route` on a call that passes a schema, the id lands in the name: one report
  // per plugin or per memory instead of one per endpoint, each with its name in the log.
  it("never holds a parameter, for any call in the client", async () => {
    answer = "no schema accepts this";
    const mark = "zq9mark";
    const strings = Array.from({ length: 6 }, () => mark);
    const objects = [mark, { projectId: mark, id: mark }, { projectId: mark }, {}, {}];
    const lists = [mark, [mark], [mark], [mark]];
    const called: Promise<unknown>[] = [];
    const walk = (group: object): void => {
      for (const member of Object.values(group)) {
        if (typeof member !== "function") walk(member);
        // Some refuse arguments of a kind they do not take, and some the answer.
        else for (const args of [strings, objects, lists]) called.push((async () => member(...args))().catch(() => {}));
      }
    };
    walk(api);
    await Promise.all(called);
    expect(sent.messages.length).toBeGreaterThan(80);
    expect(sent.messages.filter((m) => m.includes(mark))).toEqual([]);
  });
});
