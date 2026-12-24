import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { ApiError, failureOf, splitRequestId } from "./apiError.js";
import { InlineError } from "../components/sidebar/Modal.js";
import { useNotices } from "../stores/notices.js";

const reply = (status: number, body: unknown, id?: string) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: id ? { "x-request-id": id } : {},
  });

afterEach(() => vi.unstubAllGlobals());

describe("a failed request", () => {
  it("keeps the server's words, its details and the request id", async () => {
    const err = await failureOf(reply(409, { error: "it moved", code: "stale", requestId: "aaaaaaaaaa" }), { method: "PUT" });
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 409, message: "it moved (request aaaaaaaaaa)", requestId: "aaaaaaaaaa", detail: { code: "stale" },
    });
  });

  it("takes the id from the header when the body is not ours, and the caller's words when it says nothing", async () => {
    // A proxy's HTML page, or the integration API, whose body has no id by contract.
    expect(await failureOf(reply(502, "<html>", "bbbbbbbbbb"), { fallback: "Request failed" }))
      .toMatchObject({ message: "Request failed (request bbbbbbbbbb)", requestId: "bbbbbbbbbb" });
    expect((await failureOf(reply(500, ""))).message).toBe("HTTP 500");
    expect((await failureOf(reply(404, { error: "gone" }), { message: "Asset download failed." })).message).toBe("Asset download failed.");
  });

  it("shows the id only when the log has a line for it, and keeps it on the error either way", async () => {
    const say = (status: number, method: string) =>
      failureOf(reply(status, { error: `${method} ${status}`, requestId: "dddddddddd" }), { method });
    const all = await Promise.all([say(400, "POST"), say(401, "POST"), say(404, "GET"), say(403, "PUT"), say(502, "GET")]);
    expect(all.filter((e) => splitRequestId(e.message).requestId).map((e) => e.status)).toEqual([403, 502]);
    expect(all.every((e) => e.requestId === "dddddddddd")).toBe(true);
  });
});

describe("the id behind an error on screen", () => {
  it("comes apart from the words, whatever a caller put in front of them", () => {
    expect(splitRequestId("Could not delete: it broke (request cccccccccc)"))
      .toEqual({ text: "Could not delete: it broke", requestId: "cccccccccc" });
    expect(splitRequestId("Pick a name first")).toEqual({ text: "Pick a name first" });
    expect(splitRequestId(undefined)).toEqual({ text: undefined });
  });

  it("is each failure's own when two say the same thing", async () => {
    // Every unexpected 500 has the same words. Looked up by them, the older error showed the newer one's id.
    const [a, b] = await Promise.all(["aaaaaaaaaa", "bbbbbbbbbb"].map((requestId) =>
      failureOf(reply(500, { error: "Something went wrong", requestId }))));
    const shown = (e: Error) => renderToStaticMarkup(createElement(InlineError, { message: `Could not check: ${e.message}` }));
    expect(shown(a!)).toContain("Copy request id aaaaaaaaaa");
    expect(shown(b!)).toContain("Copy request id bbbbbbbbbb");
    expect(shown(a!)).toContain("Could not check: Something went wrong</span>");
  });

  it("is not offered beside an error that no request caused", () => {
    expect(renderToStaticMarkup(createElement(InlineError, { message: "Pick a name first" }))).not.toContain("request id");
  });

  it("is taken off a toast's words, from either line", () => {
    vi.stubGlobal("window", { setTimeout: () => 0 });
    const { push, clear } = useNotices.getState();
    push({ level: "error", text: "Pause failed", detail: "it broke (request eeeeeeeeee)" });
    push({ level: "error", text: "it broke (request ffffffffff)" });
    expect(useNotices.getState().toasts).toMatchObject([
      { text: "Pause failed", detail: "it broke", requestId: "eeeeeeeeee" }, { text: "it broke", requestId: "ffffffffff" },
    ]);
    clear();
  });
});
