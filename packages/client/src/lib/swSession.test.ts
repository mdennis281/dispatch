/**
 * The service worker refreshes the session by itself, beside the page, so the
 * two run into each other whenever an access token runs out. `public/sw.js` is
 * evaluated as source against a fake `self`, for the reasons in swPush.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SW_SOURCE = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../public/sw.js"), "utf8");

function loadWorker(fetchFake: (path: string, init?: { headers?: Headers }) => Response) {
  const listeners = new Map<string, (event: unknown) => void>();
  const posted: unknown[] = [];
  const self = {
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    location: { origin: "https://dispatch.test" },
    clients: { matchAll: async () => [{ postMessage: (message: unknown) => posted.push(message) }] },
  };
  const fetcher = async (input: Request | string, init?: { headers?: Headers }) => typeof input === "string"
    ? fetchFake(input, init)
    : fetchFake(new URL(input.url).pathname, { headers: input.headers });
  new Function("self", "caches", "fetch", "atob", "Headers", "Request", "Response", "URL", "setTimeout", SW_SOURCE)(
    self, {}, fetcher, () => "", Headers, Request, Response, URL, setTimeout);
  return {
    posted,
    tell: (token: string) => listeners.get("message")!({ data: { type: "auth-token", token } }),
    /** A request made by the page, as the worker answers it. */
    request: (path: string): Promise<Response> => new Promise((resolve) => {
      listeners.get("fetch")!({ request: new Request(`https://dispatch.test${path}`),
        respondWith: (answer: Promise<Response>) => resolve(answer) });
    }),
  };
}

const needsToken = (token: string, init?: { headers?: Headers }) =>
  new Response("{}", { status: init?.headers?.get("authorization") === `Bearer ${token}` ? 200 : 401 });

describe("sw.js, when the page is refreshing the session too", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("takes the token the page got instead of asking for another", async () => {
    let refreshes = 0;
    const sw = loadWorker((path, init) => {
      if (path !== "/api/auth/refresh") return needsToken("pages", init);
      refreshes++;
      return new Response("{}", { status: 409 });
    });
    sw.tell("old");
    const answer = sw.request("/api/chats");
    await vi.advanceTimersByTimeAsync(10);
    sw.tell("pages");
    await vi.advanceTimersByTimeAsync(100);
    expect((await answer).status).toBe(200);
    expect(refreshes).toBe(1);
  });

  it("outlasts a refresh whose answer was lost, and hands the page the token", async () => {
    const from = Date.now();
    const sw = loadWorker((path, init) => {
      if (path !== "/api/auth/refresh") return needsToken("new", init);
      // The server's rule: a conflict for two seconds, then a new token.
      return Date.now() - from <= 2_000 ? new Response("{}", { status: 409 })
        : new Response(JSON.stringify({ accessToken: "new" }), { status: 200 });
    });
    sw.tell("old");
    const answer = sw.request("/api/chats");
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await answer).status).toBe(200);
    expect(sw.posted).toEqual([{ type: "auth-session", session: { accessToken: "new" } }]);
  });
});
