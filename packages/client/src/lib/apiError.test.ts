import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { ApiError, failureOf, requestIdFor } from "./apiError.js";
import { InlineError } from "../components/sidebar/Modal.js";

const reply = (status: number, body: unknown, id?: string) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: id ? { "x-request-id": id } : {},
  });

describe("a failed request", () => {
  it("keeps the server's words, its details and the request id", async () => {
    const err = await failureOf(reply(409, { error: "it moved", code: "stale", requestId: "aaaaaaaaaa" }), { method: "PUT" });
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 409, message: "it moved", requestId: "aaaaaaaaaa", detail: { code: "stale" } });
  });

  it("takes the id from the header when the body is not ours, and the caller's words when it says nothing", async () => {
    // A proxy's HTML page, or the integration API, whose body has no id by contract.
    expect(await failureOf(reply(502, "<html>", "bbbbbbbbbb"), { fallback: "Request failed" }))
      .toMatchObject({ message: "Request failed", requestId: "bbbbbbbbbb" });
    expect((await failureOf(reply(500, "", undefined))).message).toBe("HTTP 500");
    expect((await failureOf(reply(404, { error: "gone" }), { message: "Asset download failed." })).message).toBe("Asset download failed.");
  });
});

describe("the id behind an error on screen", () => {
  it("is found by the words, alone or at the end of a sentence", async () => {
    await failureOf(reply(500, { error: "the disk is full", requestId: "cccccccccc" }));
    expect(requestIdFor("the disk is full")).toBe("cccccccccc");
    expect(requestIdFor("Could not delete: the disk is full")).toBe("cccccccccc");
    expect(requestIdFor("the disk is")).toBeUndefined();
    expect(requestIdFor(null)).toBeUndefined();
  });

  it("is offered only when the log has a line for it", async () => {
    const say = (status: number, method: string) =>
      failureOf(reply(status, { error: `${method} ${status}`, requestId: "dddddddddd" }), { method });
    await Promise.all([say(400, "POST"), say(401, "POST"), say(404, "GET"), say(403, "PUT"), say(502, "GET")]);
    const shown = ["POST 400", "POST 401", "GET 404", "PUT 403", "GET 502"].filter((t) => requestIdFor(t));
    expect(shown).toEqual(["PUT 403", "GET 502"]);
  });

  it("is dropped when the same words come back from a request that has none to offer", async () => {
    await failureOf(reply(500, { error: "same words", requestId: "eeeeeeeeee" }));
    await failureOf(reply(400, { error: "same words", requestId: "ffffffffff" }), { method: "POST" });
    expect(requestIdFor("same words")).toBeUndefined();
  });

  it("shows beside an inline error, and not beside one that no request caused", async () => {
    await failureOf(reply(500, { error: "it broke", requestId: "abcabcabca" }));
    expect(renderToStaticMarkup(createElement(InlineError, { message: "it broke" }))).toContain("Copy request id abcabcabca");
    expect(renderToStaticMarkup(createElement(InlineError, { message: "Pick a name first" }))).not.toContain("request id");
  });
});
